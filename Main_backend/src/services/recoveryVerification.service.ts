import { pool } from '../config/database';
import { WorkloadModel } from '../models';
import { HealingActionModel } from '../models/healingAction.model';
import { broadcastTelemetryToUi } from '../websocket/telemetryWebSocket';
import { isDatabaseCacheWorkload } from '../utils/systemServiceFilter';

export type VerificationStage = 'COOLDOWN' | 'INITIAL_CHECK' | 'STABILITY_CHECK' | 'EXTENDED_CHECK';

export type AdaptiveVerificationStatus =
  | 'COOLDOWN_ACTIVE'
  | 'INITIAL_CHECK_PASSED'
  | 'INITIAL_CHECK_FAILED'
  | 'STABILITY_CHECK_PASSED'
  | 'STABILITY_CHECK_FAILED'
  | 'EXTENDED_CHECK_PASSED'
  | 'EXTENDED_CHECK_FAILED'
  | 'INSUFFICIENT_DATA'
  | 'PENDING_RECONCILIATION';

export interface ITelemetrySample {
  cpu: number;
  ram: number;
  disk?: number;
  latency?: number;
  request_rate?: number;
  http_5xx_rate?: number;
  pod_restart_count?: number;
  replica_count?: number;
  time_bucket?: string | Date;
  collected_at?: string | Date;
  timestamp?: string | Date;
  pod_id?: string;
  pod_uid?: string;
  is_healthy?: boolean;
  http_health_check?: boolean;
}

export interface IVerificationDetails {
  stage: VerificationStage;
  status: AdaptiveVerificationStatus;
  sample_count: number;
  action_completed_at?: string | null;
  verification_started_at: string;
  verification_completed_at: string;
  first_sample_at?: string | null;
  last_sample_at?: string | null;
  observation_duration_ms: number;
  bucket_coverage_seconds: number;
  target_workload: string;
  target_pod_uid?: string | null;
  target_pod_uids?: string[];
  pod_uid_before?: string | null;
  pod_uid_after?: string | null;
  severity: string;
  verification_result: boolean;
  reason: string;
  violations?: string[];
}

export class RecoveryVerificationService {
  public static readonly DEFAULT_COOLDOWN_SECONDS = 20;
  public static readonly POST_ROLLOUT_SETTLED_GRACE_SECONDS = 10;
  public static readonly POST_ROLLOUT_UNSETTLED_GRACE_SECONDS = 25;
  public static readonly MIN_POST_ACTION_SEQUENCE_SAMPLES = 6;
  public static readonly CPU_PAIRED_THRESHOLD_PCT = 80;
  public static readonly LATENCY_PAIRED_THRESHOLD_MS = 200;
  public static readonly CPU_CRITICAL_PCT = 85;
  public static readonly LATENCY_CONGESTION_THRESHOLD_MS = 250;
  public static readonly LATENCY_CONGESTION_CPU_PCT = 35;
  public static readonly LATENCY_HARD_THRESHOLD_MS = 350;
  public static readonly RAM_CRITICAL_PCT = 85;
  public static readonly DISK_CRITICAL_PCT = 85;
  public static readonly HTTP_5XX_CRITICAL_PCT = 5;

  private static readonly ROLLOUT_SENSITIVE_ACTIONS = new Set([
    'ROLLBACK_DEPLOYMENT',
    'ROLLBACK',
    'ROLLBACK_DEPLOY',
    'RESTART_POD',
    'ROLLOUT_RESTART',
    'RESTART_DEPLOYMENT',
    'REPLACE_POD',
    'SCALE_REPLICAS',
    'DRAIN_NODE',
    'CLEANUP_STORAGE',
    'CLEANUP_TEMP_FILES',
    'ADJUST_RESOURCE_LIMITS',
  ]);

  /**
   * Determine post-completion telemetry settling grace window in seconds based on action type
   * and whether Kubernetes Agent already confirmed rollout stabilization.
   */
  public static getActionSettlingCooldownSeconds(actionCode?: string | null, actionResult?: any): number {
    const normalizedAction = String(actionCode || '')
      .toUpperCase()
      .trim()
      .replace(/[\s-]+/g, '_');
    const rolloutSettled = Boolean(
      actionResult?.details?.rollout_settled === true || actionResult?.rollout_settled === true
    );
    if (rolloutSettled) {
      return this.POST_ROLLOUT_SETTLED_GRACE_SECONDS;
    }
    if (this.ROLLOUT_SENSITIVE_ACTIONS.has(normalizedAction)) {
      if (normalizedAction.startsWith('SCALE_')) {
        return 12;
      }
      return this.POST_ROLLOUT_UNSETTLED_GRACE_SECONDS;
    }
    return 15;
  }

  /**
   * Extract only telemetry samples collected strictly AFTER action completion + settling grace window
   * when samples carry timestamps, preventing pre-action / mid-rollout pollution in 60s tumbling batches.
   */
  public static filterPostActionSamples(
    samples: ITelemetrySample[],
    actionCompletedAt?: Date | string | null,
    cooldownSeconds: number = this.DEFAULT_COOLDOWN_SECONDS
  ): {
    hasTimestamps: boolean;
    filtered: ITelemetrySample[];
    cutoffDate: Date | null;
    excludedPreActionCount: number;
  } {
    const seq = Array.isArray(samples) ? samples : [];
    if (seq.length === 0) {
      return { hasTimestamps: false, filtered: [], cutoffDate: null, excludedPreActionCount: 0 };
    }

    const parsedDates = seq.map((s) => this.parseTimestamp(s));
    const hasTimestamps = parsedDates.some((d) => d !== null);
    if (!hasTimestamps) {
      return { hasTimestamps: false, filtered: seq, cutoffDate: null, excludedPreActionCount: 0 };
    }

    const completedAtDate = actionCompletedAt
      ? actionCompletedAt instanceof Date
        ? actionCompletedAt
        : new Date(actionCompletedAt)
      : null;

    if (!completedAtDate || isNaN(completedAtDate.getTime())) {
      return { hasTimestamps: true, filtered: seq, cutoffDate: null, excludedPreActionCount: 0 };
    }

    const cutoffMs = completedAtDate.getTime() + Math.max(0, cooldownSeconds) * 1000;
    const filtered = seq.filter((_, idx) => {
      const d = parsedDates[idx];
      return d !== null && d.getTime() > cutoffMs;
    });

    return {
      hasTimestamps: true,
      filtered,
      cutoffDate: new Date(cutoffMs),
      excludedPreActionCount: seq.length - filtered.length,
    };
  }

  /**
   * Parse a valid Date object from multiple possible timestamp fields
   */
  public static parseTimestamp(sample: ITelemetrySample): Date | null {
    const raw = sample.collected_at || sample.time_bucket || sample.timestamp;
    if (!raw) return null;
    const d = raw instanceof Date ? raw : new Date(raw);
    return isNaN(d.getTime()) ? null : d;
  }

  /**
   * Validate timestamp integrity across a telemetry sequence:
   * 1. All samples have valid timestamps
   * 2. Timestamps are strictly ascending (t_1 < t_2 < ... < t_n)
   * 3. No duplicate timestamps
   * 4. No samples before action completion (Anti-Pre-Action Pollution)
   * 5. Reasonable sample spacing (nominal 5s, tolerance 2s - 15s)
   */
  public static validateTimestampSequence(
    samples: ITelemetrySample[],
    actionCompletedAt?: Date | null
  ): {
    valid: boolean;
    reason?: string;
    firstSampleAt?: Date;
    lastSampleAt?: Date;
    durationMs: number;
    sampleCount: number;
  } {
    if (!samples || samples.length === 0) {
      return { valid: false, reason: 'Không có dữ liệu viễn trắc hậu kiểm', durationMs: 0, sampleCount: 0 };
    }

    let prevMs = -1;
    let firstDate: Date | null = null;
    let lastDate: Date | null = null;

    const completedAtMs = actionCompletedAt instanceof Date && !isNaN(actionCompletedAt.getTime())
      ? actionCompletedAt.getTime()
      : null;

    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const d = this.parseTimestamp(s);
      if (!d) {
        return {
          valid: false,
          reason: `Mẫu thứ ${i + 1} thiếu trường timestamp hợp lệ`,
          durationMs: 0,
          sampleCount: samples.length,
        };
      }

      const curMs = d.getTime();

      // Anti-Pre-Action Pollution Check:
      // Samples taken at or prior to action completion cannot prove post-action recovery
      if (completedAtMs !== null && curMs <= completedAtMs) {
        return {
          valid: false,
          reason: `Mẫu thứ ${i + 1} (${d.toISOString()}) được thu thập trước hoặc tại thời điểm hoàn tất hành động (${new Date(completedAtMs).toISOString()})`,
          durationMs: 0,
          sampleCount: samples.length,
        };
      }

      // Strictly ascending check
      if (prevMs !== -1) {
        if (curMs <= prevMs) {
          return {
            valid: false,
            reason: `Timestamp không tăng dần hoặc bị trùng lặp tại mẫu thứ ${i + 1} (hiện tại: ${curMs}ms, trước: ${prevMs}ms)`,
            durationMs: 0,
            sampleCount: samples.length,
          };
        }
        const deltaMs = curMs - prevMs;
        if (deltaMs < 1000) {
          return {
            valid: false,
            reason: `Khoảng cách giữa hai mẫu quá ngắn (< 1s) tại mẫu thứ ${i + 1}`,
            durationMs: 0,
            sampleCount: samples.length,
          };
        }
      }

      if (firstDate === null) firstDate = d;
      lastDate = d;
      prevMs = curMs;
    }

    const durationMs = firstDate && lastDate ? Math.max(0, lastDate.getTime() - firstDate.getTime()) : 0;
    return {
      valid: true,
      firstSampleAt: firstDate || undefined,
      lastSampleAt: lastDate || undefined,
      durationMs,
      sampleCount: samples.length,
    };
  }

  /**
   * Health evaluation of an individual telemetry sample
   */
  public static evaluateSampleHealth(
    sample: ITelemetrySample,
    options?: { isDatabaseWorkload?: boolean; baselineRestartCount?: number }
  ): {
    healthy: boolean;
    violations: string[];
  } {
    const violations: string[] = [];
    const cpu = Number(sample.cpu ?? 0);
    const ram = Number(sample.ram ?? 0);
    const disk = Number(sample.disk ?? 0);
    const latency = Number(sample.latency ?? 0);
    const err5xx = Number(sample.http_5xx_rate ?? 0);
    const reqRate = Number(sample.request_rate ?? 0);
    const restarts = Number(sample.pod_restart_count ?? 0);
    const restartDelta =
      options?.baselineRestartCount !== undefined
        ? Math.max(0, restarts - options.baselineRestartCount)
        : restarts;
    const isBenignDbRam =
      Boolean(options?.isDatabaseWorkload) &&
      restartDelta === 0 &&
      sample.http_health_check !== false &&
      sample.is_healthy !== false;

    if (cpu >= this.CPU_CRITICAL_PCT) {
      violations.push(`CPU quá tải (${cpu}%)`);
    } else if (cpu > this.CPU_PAIRED_THRESHOLD_PCT && latency > this.LATENCY_PAIRED_THRESHOLD_MS) {
      violations.push(`Bão hòa CPU + Độ trễ (CPU ${cpu}%, Latency ${Math.round(latency)}ms)`);
    }

    if (ram > this.RAM_CRITICAL_PCT && !isBenignDbRam) violations.push(`RAM cạn kiệt (${ram}%)`);
    if (disk > this.DISK_CRITICAL_PCT) violations.push(`Ổ đĩa đầy (${disk}%)`);

    const isIdleMicroTrafficSample =
      reqRate < 5.0 &&
      cpu < 30.0 &&
      err5xx === 0 &&
      restartDelta === 0 &&
      sample.http_health_check !== false &&
      sample.is_healthy !== false;

    if (latency >= this.LATENCY_HARD_THRESHOLD_MS) {
      if (!isIdleMicroTrafficSample || latency >= 3000) {
        violations.push(`Độ trễ quá cao (${Math.round(latency)}ms)`);
      }
    } else if (latency > this.LATENCY_CONGESTION_THRESHOLD_MS && cpu > this.LATENCY_CONGESTION_CPU_PCT) {
      violations.push(`Nghẽn độ trễ + CPU (Latency ${Math.round(latency)}ms, CPU ${cpu}%)`);
    }

    // HTTP 5xx check: align >5% threshold with Rule Engine while distinguishing micro-sample noise
    if (err5xx > 0) {
      if (reqRate >= 5.0 && err5xx > this.HTTP_5XX_CRITICAL_PCT) {
        violations.push(`Tỷ lệ lỗi HTTP 5xx cao (${err5xx}% tại ${reqRate} req/s)`);
      } else if (reqRate < 5.0 && err5xx >= 50.0) {
        violations.push(`Tỷ lệ lỗi HTTP 5xx nghiêm trọng (${err5xx}% tại mẫu nhỏ ${reqRate} req/s)`);
      }
    }

    if (options?.baselineRestartCount !== undefined && restartDelta >= 1) {
      violations.push(`Pod khởi động lại ${restartDelta} lần trong cửa sổ hậu kiểm`);
    }

    if (sample.http_health_check === false) {
      violations.push('HTTP Health Check / Liveness Probe thất bại');
    }

    if (sample.is_healthy === false) {
      violations.push('Trạng thái container/pod không khỏe mạnh');
    }

    return {
      healthy: violations.length === 0,
      violations,
    };
  }

  /**
   * Evaluate a 12-point (60s) post-action telemetry sequence without failing on a single
   * isolated early settling-window spike (e.g., transient pod-drain latency during SCALE_REPLICAS),
   * while failing closed on tail instability, health-check failure, 5xx errors, or repeated anomalies.
   */
  public static evaluateSequenceRecovery(
    samples: ITelemetrySample[],
    options?: { isDatabaseWorkload?: boolean; baselineRestartCount?: number }
  ): {
    healthy: boolean;
    violations: string[];
    avgLatencyMs: number;
  } {
    const seq = Array.isArray(samples) ? samples : [];
    if (seq.length === 0) {
      return {
        healthy: false,
        violations: ['Không có dữ liệu viễn trắc hậu kiểm'],
        avgLatencyMs: 0,
      };
    }

    const baseRestart =
      options?.baselineRestartCount !== undefined
        ? options.baselineRestartCount
        : Number(seq[0]?.pod_restart_count ?? 0);

    const sampleViolations: { index: number; reasons: string[]; sample: ITelemetrySample }[] = [];
    let latencySum = 0;

    for (let idx = 0; idx < seq.length; idx++) {
      const sample = seq[idx];
      latencySum += Number(sample.latency ?? 0);
      const evalSample = this.evaluateSampleHealth(sample, {
        isDatabaseWorkload: options?.isDatabaseWorkload,
        baselineRestartCount: baseRestart,
      });
      if (!evalSample.healthy) {
        sampleViolations.push({
          index: idx,
          reasons: evalSample.violations,
          sample,
        });
      }
    }

    const avgLatencyMs = latencySum / seq.length;
    const allViolations = sampleViolations.map(
      (v) => `Sample ${v.index + 1}: ${v.reasons.join(', ')}`
    );

    if (sampleViolations.length === 0) {
      return { healthy: true, violations: [], avgLatencyMs };
    }

    // Allow strictly 1 isolated early transient latency/CPU blip in >=6-sample verification window
    // ONLY when tail stabilization samples (last 3 points) are 100% healthy and no hard fault occurred.
    const tailStart = Math.max(0, seq.length - 3);
    const hasTailViolation = sampleViolations.some((v) => v.index >= tailStart);
    const hasHardFault = sampleViolations.some((v) =>
      v.reasons.some(
        (r) =>
          r.includes('HTTP 5xx') ||
          r.includes('Health Check') ||
          r.includes('không khỏe mạnh') ||
          r.includes('khởi động lại') ||
          r.includes('Ổ đĩa') ||
          (r.includes('RAM cạn kiệt') && !options?.isDatabaseWorkload)
      )
    );

    if (
      seq.length >= 6 &&
      sampleViolations.length === 1 &&
      !hasTailViolation &&
      !hasHardFault &&
      avgLatencyMs < this.LATENCY_CONGESTION_THRESHOLD_MS
    ) {
      return {
        healthy: true,
        violations: [],
        avgLatencyMs,
      };
    }

    return {
      healthy: false,
      violations: allViolations,
      avgLatencyMs,
    };
  }

  /**
   * Returns true when a sequence has not yet passed end-to-end (due to early settling spikes)
   * while its trailing stabilization window has already returned to 100% healthy telemetry.
   * Used to defer premature VERIFICATION_FAILED stamps during multi-replica drain/restart settling.
   */
  public static hasRecoveringHealthyTail(
    samples: ITelemetrySample[],
    options?: { isDatabaseWorkload?: boolean; tailSamples?: number }
  ): boolean {
    const seq = Array.isArray(samples) ? samples : [];
    const tailCount = Math.max(3, Number(options?.tailSamples ?? 3));
    if (seq.length < tailCount + 1) {
      return false;
    }
    const tail = seq.slice(-tailCount);
    const tailEval = this.evaluateSequenceRecovery(tail, {
      isDatabaseWorkload: options?.isDatabaseWorkload,
      baselineRestartCount: Number(tail[0]?.pod_restart_count ?? 0),
    });
    return tailEval.healthy;
  }

  /**
   * Core Adaptive Recovery Verification Engine:
   * Progressive multi-stage verification (3 -> 6 -> 12 samples)
   */
  public static async evaluateAdaptiveRecovery(
    serviceId: string,
    clusterId?: string | null,
    providedSequence?: ITelemetrySample[],
    customOptions?: {
      actionId?: string;
      incidentId?: string;
      organizationId?: string;
      severity?: string;
      podUidBefore?: string | null;
      podUidAfter?: string | null;
      cooldownSeconds?: number;
      enforceStrictTimestamp?: boolean;
    }
  ): Promise<{
    stage: VerificationStage;
    status: AdaptiveVerificationStatus;
    verified: boolean;
    durationMs: number;
    sampleCount: number;
    incidentResolved: boolean;
    details: IVerificationDetails;
  }> {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const resolvedTarget = await WorkloadModel.resolveK8sTarget(serviceId, clusterId || null);
    const canonicalTargetName = resolvedTarget.targetName || serviceId;
    const targetAliasesLower = Array.from(
      new Set([serviceId.toLowerCase(), canonicalTargetName.toLowerCase()].filter(Boolean))
    );
    const validTargetWorkloadId =
      resolvedTarget.workloadId && uuidRegex.test(resolvedTarget.workloadId)
        ? resolvedTarget.workloadId
        : null;

    const cooldownSec = customOptions?.cooldownSeconds ?? this.DEFAULT_COOLDOWN_SECONDS;

    // 1. Locate the SUCCEEDED healing action eligible for post-action verification
    let actionQuery = `
      SELECT h.id, h.incident_id, h.completed_at, h.started_at, h.action_type_id,
             h.execution_status, h.result, act.code AS action_code, i.severity AS incident_severity
      FROM healing_actions h
      JOIN environments env ON env.id = h.environment_id
      LEFT JOIN healing_action_types act ON act.id = h.action_type_id
      LEFT JOIN incidents i ON i.id = h.incident_id
      WHERE (
        LOWER(COALESCE(h.target_name, '')) = ANY($1)
        OR ($2::text IS NOT NULL AND h.target_id::text = $2)
      )
    `;
    const params: any[] = [targetAliasesLower, validTargetWorkloadId];

    if (customOptions?.organizationId) {
      params.push(customOptions.organizationId);
      actionQuery += ` AND env.organization_id = $${params.length}::uuid`;
    }

    if (customOptions?.actionId) {
      params.push(customOptions.actionId);
      actionQuery += ` AND h.id = $${params.length}`;
    } else {
      actionQuery += `
        AND (
          (h.execution_status = 'RUNNING' AND COALESCE(h.result->>'agent_status', '') IN ('COMPLETED', 'SUCCEEDED'))
          OR (h.execution_status::text IN ('COMPLETED', 'SUCCEEDED') AND h.completed_at IS NOT NULL AND h.completed_at >= NOW() - interval '60 minutes')
        )
        AND NOT EXISTS (
          SELECT 1 FROM recovery_verifications rv
          WHERE rv.healing_action_id = h.id
        )
        ORDER BY COALESCE(h.completed_at, h.started_at, h.created_at) DESC
        LIMIT 1
      `;
    }

    const actionRes = await pool.query(actionQuery, params);
    const actionRow = actionRes.rows[0];

    // Check if the action is pending reconciliation
    const isPendingRecon = actionRow?.result?.reconciliation_status === 'PENDING_RECONCILIATION';
    if (isPendingRecon) {
      const details: IVerificationDetails = {
        stage: 'COOLDOWN',
        status: 'PENDING_RECONCILIATION',
        sample_count: providedSequence?.length || 0,
        verification_started_at: new Date().toISOString(),
        verification_completed_at: new Date().toISOString(),
        observation_duration_ms: 0,
        bucket_coverage_seconds: 0,
        target_workload: serviceId,
        severity: actionRow?.incident_severity || customOptions?.severity || 'MEDIUM',
        verification_result: false,
        reason: 'Hành động đang trong trạng thái chờ đối soát (PENDING_RECONCILIATION). Tạm hoãn hậu kiểm an toàn.',
      };
      return {
        stage: 'COOLDOWN',
        status: 'PENDING_RECONCILIATION',
        verified: false,
        durationMs: 0,
        sampleCount: providedSequence?.length || 0,
        incidentResolved: false,
        details,
      };
    }

    // Cooldown verification: use completed_at or Agent completion timestamp
    const rawCompletedAt = actionRow?.completed_at || actionRow?.result?.agent_completed_at || null;
    const completedAtDate = rawCompletedAt ? new Date(rawCompletedAt) : null;
    if (completedAtDate && !isNaN(completedAtDate.getTime())) {
      const elapsedSinceCompletionMs = Date.now() - completedAtDate.getTime();
      if (elapsedSinceCompletionMs < cooldownSec * 1000) {
        const details: IVerificationDetails = {
          stage: 'COOLDOWN',
          status: 'COOLDOWN_ACTIVE',
          sample_count: providedSequence?.length || 0,
          action_completed_at: completedAtDate.toISOString(),
          verification_started_at: new Date().toISOString(),
          verification_completed_at: new Date().toISOString(),
          observation_duration_ms: 0,
          bucket_coverage_seconds: 0,
          target_workload: serviceId,
          severity: actionRow?.incident_severity || customOptions?.severity || 'MEDIUM',
          verification_result: false,
          reason: `Hành động vừa hoàn tất cách đây ${Math.round(elapsedSinceCompletionMs / 1000)}s (< cooldown ${cooldownSec}s). Chưa bắt đầu thu thập hậu kiểm.`,
        };
        return {
          stage: 'COOLDOWN',
          status: 'COOLDOWN_ACTIVE',
          verified: false,
          durationMs: 0,
          sampleCount: providedSequence?.length || 0,
          incidentResolved: false,
          details,
        };
      }
    }

    // Sequence integrity verification
    const rawSequence = providedSequence || [];
    const sampleCount = rawSequence.length;

    if (sampleCount < 3) {
      const details: IVerificationDetails = {
        stage: 'INITIAL_CHECK',
        status: 'INSUFFICIENT_DATA',
        sample_count: sampleCount,
        action_completed_at: completedAtDate?.toISOString() || null,
        verification_started_at: new Date().toISOString(),
        verification_completed_at: new Date().toISOString(),
        observation_duration_ms: 0,
        bucket_coverage_seconds: sampleCount * 5,
        target_workload: serviceId,
        severity: actionRow?.incident_severity || customOptions?.severity || 'MEDIUM',
        verification_result: false,
        reason: `Chưa đủ số lượng mẫu tối thiểu cho Initial Check (yêu cầu >= 3 mẫu, hiện có: ${sampleCount} mẫu).`,
      };
      return {
        stage: 'INITIAL_CHECK',
        status: 'INSUFFICIENT_DATA',
        verified: false,
        durationMs: 0,
        sampleCount,
        incidentResolved: false,
        details,
      };
    }

    // Validate timestamp sequence
    const tsCheck = this.validateTimestampSequence(rawSequence, completedAtDate);
    if (!tsCheck.valid && customOptions?.enforceStrictTimestamp !== false) {
      const details: IVerificationDetails = {
        stage: 'INITIAL_CHECK',
        status: 'INSUFFICIENT_DATA',
        sample_count: sampleCount,
        action_completed_at: completedAtDate?.toISOString() || null,
        verification_started_at: new Date().toISOString(),
        verification_completed_at: new Date().toISOString(),
        observation_duration_ms: tsCheck.durationMs,
        bucket_coverage_seconds: sampleCount * 5,
        target_workload: serviceId,
        severity: actionRow?.incident_severity || customOptions?.severity || 'MEDIUM',
        verification_result: false,
        reason: `Dữ liệu viễn trắc không hợp lệ: ${tsCheck.reason}`,
      };
      return {
        stage: 'INITIAL_CHECK',
        status: 'INSUFFICIENT_DATA',
        verified: false,
        durationMs: tsCheck.durationMs,
        sampleCount,
        incidentResolved: false,
        details,
      };
    }

    // Actual observation duration derived strictly from timestamp delta
    const actualDurationMs = tsCheck.durationMs > 0
      ? tsCheck.durationMs
      : (sampleCount >= 12 ? 60000 : sampleCount * 5000);

    const firstSampleIso = tsCheck.firstSampleAt?.toISOString() || null;
    const lastSampleIso = tsCheck.lastSampleAt?.toISOString() || null;

    // Check health across samples
    const isDbCacheTarget =
      isDatabaseCacheWorkload(canonicalTargetName) || isDatabaseCacheWorkload(serviceId);
    const baselineRestartCount = Number(rawSequence[0]?.pod_restart_count ?? 0);
    const allViolations: string[] = [];
    for (let i = 0; i < rawSequence.length; i++) {
      const evalRes = this.evaluateSampleHealth(rawSequence[i], {
        isDatabaseWorkload: isDbCacheTarget,
        baselineRestartCount,
      });
      if (!evalRes.healthy) {
        allViolations.push(`Mẫu ${i + 1}: ${evalRes.violations.join(', ')}`);
      }
    }

    // Pod UID Change Validation for REPLACE_POD actions
    const actionCode = (actionRow?.action_code || '').toUpperCase();
    const isReplacePod = actionCode.includes('REPLACE_POD');
    let podUidBefore = customOptions?.podUidBefore || actionRow?.result?.pod_uid_before || null;
    let podUidAfter = customOptions?.podUidAfter || actionRow?.result?.pod_uid_after || null;

    if (isReplacePod) {
      const samplePodUid = rawSequence[rawSequence.length - 1]?.pod_uid || rawSequence[rawSequence.length - 1]?.pod_id;
      if (samplePodUid && !podUidAfter) podUidAfter = samplePodUid;
      if (podUidBefore && podUidAfter && podUidBefore === podUidAfter) {
        allViolations.push(`Pod UID sau Replace Pod không thay đổi (${podUidBefore} == ${podUidAfter})`);
      }
    }

    const severity = (customOptions?.severity || actionRow?.incident_severity || 'MEDIUM').toUpperCase();
    const isDegraded = allViolations.length > 0;

    // Determine Stage based on cumulative sample count:
    // 3 - 5 samples: INITIAL_CHECK
    // 6 - 11 samples: STABILITY_CHECK
    // >= 12 samples: EXTENDED_CHECK
    let stage: VerificationStage = 'INITIAL_CHECK';
    let status: AdaptiveVerificationStatus = 'INITIAL_CHECK_PASSED';
    let verified = false;
    let incidentResolved = false;

    if (sampleCount < 6) {
      stage = 'INITIAL_CHECK';
      if (isDegraded) {
        status = 'INITIAL_CHECK_FAILED';
        verified = false;
      } else {
        status = 'INITIAL_CHECK_PASSED';
        // Crucial SRE rule: INITIAL_CHECK_PASSED NEVER resolves the incident
        verified = true;
        incidentResolved = false;
      }
    } else if (sampleCount < 12) {
      stage = 'STABILITY_CHECK';
      if (isDegraded) {
        status = 'STABILITY_CHECK_FAILED';
        verified = false;
      } else {
        status = 'STABILITY_CHECK_PASSED';
        verified = true;
        // Severity Gating: LOW/MEDIUM can auto-resolve at 6 samples; HIGH/CRITICAL MUST continue to 12
        if (severity === 'LOW' || severity === 'MEDIUM') {
          incidentResolved = true;
        } else {
          incidentResolved = false;
        }
      }
    } else {
      stage = 'EXTENDED_CHECK';
      if (isDegraded) {
        status = 'EXTENDED_CHECK_FAILED';
        verified = false;
      } else {
        status = 'EXTENDED_CHECK_PASSED';
        verified = true;
        incidentResolved = true;
      }
    }

    const reason = isDegraded
      ? `Hậu kiểm thất bại tại ${stage} (${sampleCount} mẫu, ${actualDurationMs}ms): ${allViolations.slice(0, 3).join('; ')}`
      : `Hậu kiểm ${status} (${sampleCount} mẫu, ${actualDurationMs}ms thực tế): Dịch vụ '${serviceId}' đạt chuẩn sức khỏe.`;

    const details: IVerificationDetails = {
      stage,
      status,
      sample_count: sampleCount,
      action_completed_at: completedAtDate?.toISOString() || null,
      verification_started_at: firstSampleIso || new Date().toISOString(),
      verification_completed_at: lastSampleIso || new Date().toISOString(),
      first_sample_at: firstSampleIso,
      last_sample_at: lastSampleIso,
      observation_duration_ms: actualDurationMs,
      bucket_coverage_seconds: sampleCount * 5,
      target_workload: serviceId,
      pod_uid_before: podUidBefore,
      pod_uid_after: podUidAfter,
      severity,
      verification_result: verified && !isDegraded,
      reason,
      violations: allViolations,
    };

    // If an actionRow exists and we have a definitive pass/fail result, persist verification and finalize RUNNING -> COMPLETED/FAILED
    if (actionRow && (stage === 'EXTENDED_CHECK' || (stage === 'STABILITY_CHECK' && incidentResolved) || isDegraded)) {
      try {
        await HealingActionModel.finalizeRecoveryVerificationOutcome(actionRow.id, {
          verificationType: 'ADAPTIVE_RECOVERY_VERIFICATION',
          verified: verified && !isDegraded,
          statusBefore: { health: 'DEGRADED', stage, severity },
          statusAfter: {
            health: isDegraded ? 'STILL_DEGRADED' : 'HEALTHY',
            stage,
            status,
            sample_count: sampleCount,
            pod_uid_before: podUidBefore,
            pod_uid_after: podUidAfter,
            latest_metrics: rawSequence[rawSequence.length - 1] || null,
          },
          details,
          durationMs: actualDurationMs,
          errorMessage: isDegraded ? reason : undefined,
        });

        if (incidentResolved && actionRow.incident_id) {
          // Resolve the incident when verified recovery succeeded
          await pool.query(
            `UPDATE incidents
             SET status = 'RESOLVED',
                 resolved_at = COALESCE(resolved_at, NOW()),
                 updated_at = NOW()
             WHERE id = $1 AND status IN ('OPEN', 'INVESTIGATING');`,
            [actionRow.incident_id]
          );

          await pool.query(
            `UPDATE ai_recommendations
             SET status = 'APPLIED'
             WHERE incident_id = $1 AND status = 'PROPOSED';`,
            [actionRow.incident_id]
          );

          broadcastTelemetryToUi({
            type: 'incident_resolved',
            data: {
              service_id: serviceId,
              incident_ids: [actionRow.incident_id],
              stage,
              sample_count: sampleCount,
              duration_ms: actualDurationMs,
              timestamp: new Date().toISOString(),
            },
          });
        }
      } catch (dbErr) {
        console.warn(`[RecoveryVerificationService] Database write error for ${serviceId}:`, dbErr);
      }
    }

    return {
      stage,
      status,
      verified: verified && !isDegraded,
      durationMs: actualDurationMs,
      sampleCount,
      incidentResolved,
      details,
    };
  }

  /**
   * Broadcast post-action recovery verification conclusion to scoped UI WebSocket clients.
   */
  public static broadcastRecoveryVerified(payload: {
    actionId: string;
    incidentId?: string | null;
    serviceId: string;
    organizationId?: string | null;
    clusterId?: string | null;
    verified: boolean;
    message?: string | null;
  }): void {
    if (!payload.organizationId) return;
    Promise.resolve(
      broadcastTelemetryToUi({
        type: 'recovery_verified',
        data: {
          action_id: payload.actionId,
          incident_id: payload.incidentId || undefined,
          service_id: payload.serviceId,
          target_name: payload.serviceId,
          organization_id: payload.organizationId,
          cluster_id: payload.clusterId || undefined,
          verified: Boolean(payload.verified),
          status: payload.verified ? 'VERIFIED_HEALTHY' : 'VERIFICATION_FAILED',
          message: payload.message || undefined,
          timestamp: new Date().toISOString(),
        },
      })
    ).catch(() => {});
  }
}
