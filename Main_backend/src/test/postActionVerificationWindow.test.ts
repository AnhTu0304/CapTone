import test, { describe, afterEach, after, mock } from 'node:test';
import assert from 'node:assert';
import { pool } from '../config/database';
import { closeRedis } from '../config/redis';
import { AiService } from '../services/ai.service';
import { TelemetryAggregatorService } from '../services/telemetryAggregator.service';
import { TelemetryBufferService } from '../services/telemetryBuffer.service';
import { TelemetryPipelineService } from '../services/telemetryPipeline.service';
import { RecoveryVerificationService, ITelemetrySample } from '../services/recoveryVerification.service';
import { HealingActionModel } from '../models/healingAction.model';
import { HealingActionService } from '../services/healingAction.service';
import {
  WorkloadModel,
  IncidentModel,
  MetricModel,
  RcaModel,
  RecommendationModel,
  EnvironmentModel,
  OrganizationModel,
} from '../models';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ENV_ID = 'e0000000-0000-0000-0000-000000000001';
const CLUSTER_ID = '8ea9ecbf-c5c2-44b2-b149-0f496665c0b6';

function buildMixedBatch(actionCompletedAtMs: number, postCutoffStartIndex: number): ITelemetrySample[] {
  // Construct 12 points (5s intervals) where early points fall inside pre-action / rollout settling window
  // and later points fall strictly after actionCompletedAt + grace.
  const firstPostCutoffMs = actionCompletedAtMs + 25_000 + 5_000;
  return Array.from({ length: 12 }, (_, idx) => {
    const sampleMs = firstPostCutoffMs + (idx - postCutoffStartIndex) * 5_000;
    const isDegraded = idx < postCutoffStartIndex;
    return {
      cpu: isDegraded ? 68 : 12,
      ram: isDegraded ? 45 : 30,
      disk: 12,
      request_rate: isDegraded ? 15 : 2.5,
      latency: isDegraded ? 4100 : 40,
      http_5xx_rate: isDegraded ? 100 : 0,
      pod_restart_count: 0,
      replica_count: isDegraded ? 4 : 2,
      is_healthy: !isDegraded,
      http_health_check: !isDegraded,
      time_bucket: new Date(sampleMs).toISOString(),
    };
  });
}

describe('Post-action recovery verification window & pre-action sample filtering', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await closeRedis().catch(() => {});
  });

  test('filterPostActionSamples excludes pre-action / mid-rollout metrics and keeps settled tail', () => {
    assert.strictEqual(
      RecoveryVerificationService.getActionSettlingCooldownSeconds('ROLLBACK_DEPLOYMENT', {
        details: { rollout_settled: true },
      }),
      10
    );
    assert.strictEqual(
      RecoveryVerificationService.getActionSettlingCooldownSeconds('ROLLBACK_DEPLOYMENT', {}),
      25
    );
    assert.strictEqual(
      RecoveryVerificationService.getActionSettlingCooldownSeconds('TEMPORARY_IP_BLOCK', {}),
      15
    );
    assert.strictEqual(
      RecoveryVerificationService.getActionSettlingCooldownSeconds('SCALE_REPLICAS', {}),
      12
    );

    const completedAtMs = Date.now() - 60_000;
    // Indices 0..4 (5 points) are <= completedAt + 25s with 100% 5xx; indices 5..11 (7 points) are healthy after settling
    const mixedBatch = buildMixedBatch(completedAtMs, 5);

    const postFilter = RecoveryVerificationService.filterPostActionSamples(
      mixedBatch,
      new Date(completedAtMs),
      25
    );
    assert.strictEqual(postFilter.hasTimestamps, true);
    assert.strictEqual(postFilter.excludedPreActionCount, 5);
    assert.strictEqual(postFilter.filtered.length, 7);

    const evalRes = RecoveryVerificationService.evaluateSequenceRecovery(postFilter.filtered);
    assert.strictEqual(evalRes.healthy, true);

    // Untimed batches (legacy synthetic tests) preserve full sequence without filtering
    const untimed = Array.from({ length: 12 }, () => ({
      cpu: 10,
      ram: 30,
      disk: 10,
      latency: 40,
      http_5xx_rate: 0,
      request_rate: 5,
      pod_restart_count: 0,
    }));
    const untimedFilter = RecoveryVerificationService.filterPostActionSamples(untimed, new Date(completedAtMs), 25);
    assert.strictEqual(untimedFilter.hasTimestamps, false);
    assert.strictEqual(untimedFilter.filtered.length, 12);
  });

  test('AiService.analyzeRootCause uses 65s wait window and defers or passes mixed ROLLBACK_DEPLOYMENT batches', async () => {
    const executedSql: string[] = [];
    const finalizedCalls: any[] = [];
    const actionCompletedAtMs = Date.now() - 70_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async () => ({
      workloadId: '46cc7435-0e81-41d5-866e-8d14b35581b5',
      targetName: 'ecommerce-store-app',
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(EnvironmentModel, 'findByIdOrName', async () => ({
      id: ENV_ID,
      organization_id: ORG_ID,
    } as any));
    mock.method(OrganizationModel, 'findFirst', async () => ({ id: ORG_ID } as any));
    mock.method(IncidentModel, 'findOpenIncident', async () => null);
    mock.method(IncidentModel, 'create', async () => ({
      id: '22222222-2222-4222-8222-222222222222',
      created_at: new Date().toISOString(),
    } as any));
    mock.method(RcaModel, 'createAnalysis', async () => ({
      id: '33333333-3333-4333-8333-333333333333',
    } as any));
    mock.method(RcaModel, 'createEvidences', async () => []);
    mock.method(RecommendationModel, 'findActionTypeIdByName', async () => 'd0000000-0000-0000-0000-000000000003');
    mock.method(RecommendationModel, 'create', async () => ({
      id: '44444444-4444-4444-8444-844444444444',
    } as any));
    mock.method(pool, 'connect', async () => ({
      query: async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('RETURNING')) {
          return { rows: [{ id: '11111111-1111-4111-8111-111111111111', created_at: new Date().toISOString() }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    }));
    mock.method(globalThis, 'fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        service_id: 'ecommerce-store-app',
        root_cause: { cause: 'High latency transient', confidence: 0.72, severity: 'MEDIUM' },
        evidence: ['Early batch spike'],
        recommendation: { action: 'NO_ACTION', reason: 'Settled cleanly', priority: 'LOW' },
        explanation: 'Recovered after rollback',
        historical_context_used: false,
        similar_incident_ids: [],
      }),
    } as any));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });

    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        executedSql.push(sql);
        if (sql.includes('AS effective_completed_at')) {
          return {
            rows: [
              {
                id: 'act-rollback-1',
                execution_status: 'RUNNING',
                action_code: 'ROLLBACK_DEPLOYMENT',
                target_name: 'ecommerce-store-app',
                action_result: { agent_status: 'COMPLETED', details: { rollout_settled: false } },
                effective_completed_at: new Date(actionCompletedAtMs).toISOString(),
              },
            ],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // Case A: Batch recovered on indices 9..11 (only 3 post-cutoff samples < 6) -> MUST DEFER, NOT FAIL!
    const tooEarlyBatch = buildMixedBatch(actionCompletedAtMs, 9);
    await AiService.analyzeRootCause({
      service_id: 'ecommerce-store-app',
      risk_type: 'HIGH_LATENCY',
      confidence: 0.85,
      metric_sequence: tooEarlyBatch,
      metrics: tooEarlyBatch[11] as any,
      environment_id: ENV_ID,
      cluster_id: CLUSTER_ID,
    } as any);

    const unvSql = executedSql.find((q) => q.includes('AS effective_completed_at'));
    assert.ok(unvSql, 'Expected unverified action SQL query');
    assert.match(unvSql!, /interval '65 seconds'/i);
    assert.doesNotMatch(unvSql!, /interval '35 seconds'/i);
    assert.strictEqual(
      finalizedCalls.length,
      0,
      'Must defer verification when fewer than 6 post-settling samples exist in the batch'
    );

    // Case B: Batch has 8 clean post-cutoff samples (indices 4..11 healthy) despite 4 pre-cutoff 5xx samples -> PASS!
    const settledBatch = buildMixedBatch(actionCompletedAtMs, 4);
    await AiService.analyzeRootCause({
      service_id: 'ecommerce-store-app',
      risk_type: 'HIGH_LATENCY',
      confidence: 0.85,
      metric_sequence: settledBatch,
      metrics: settledBatch[11] as any,
      environment_id: ENV_ID,
      cluster_id: CLUSTER_ID,
    } as any);

    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, true);
    assert.strictEqual(finalizedCalls[0].verification.details.status, 'VERIFIED_HEALTHY');
    assert.strictEqual(finalizedCalls[0].verification.details.post_action_samples_evaluated, 8);
    assert.strictEqual(finalizedCalls[0].verification.details.excluded_pre_action_samples, 4);
  });

  test('TelemetryPipelineService.autoResolveIfRecovered avoids false failure during settling and passes on clean tail', async () => {
    const finalizedCalls: any[] = [];
    const actionCompletedAtMs = Date.now() - 45_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'connect', async () => ({
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => {},
    }));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('FROM healing_actions h') && sql.includes('AS effective_completed_at')) {
        return {
          rows: [
            {
              id: 'act-rollback-auto-1',
              incident_id: 'inc-rollback-1',
              action_code: 'ROLLBACK_DEPLOYMENT',
              action_result: { details: { rollout_settled: true } },
              effective_completed_at: new Date(actionCompletedAtMs).toISOString(),
            },
          ],
          rowCount: 1,
        } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // Case A: Only 3 samples after completedAt + 10s grace -> defer instead of writing VERIFICATION_FAILED
    const firstPostMs = actionCompletedAtMs + 10_000 + 5_000;
    const partialBatch: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => {
      const sampleMs = firstPostMs + (idx - 9) * 5_000;
      const isDegraded = idx < 9;
      return {
        cpu: 10,
        ram: 30,
        disk: 10,
        request_rate: 2,
        latency: isDegraded ? 3000 : 35,
        http_5xx_rate: isDegraded ? 100 : 0,
        pod_restart_count: 0,
        replica_count: 2,
        time_bucket: new Date(sampleMs).toISOString(),
      };
    });

    await TelemetryPipelineService.autoResolveIfRecovered('ecommerce-store-app', CLUSTER_ID, partialBatch, ORG_ID);
    assert.strictEqual(finalizedCalls.length, 0, 'Must defer instead of false-failing when < 6 post-action samples');

    // Case B: 7 clean samples after completedAt + 10s grace while first 5 points were pre-settling 5xx -> VERIFIED_HEALTHY
    const recoveredBatch: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => {
      const sampleMs = firstPostMs + (idx - 5) * 5_000;
      const isDegraded = idx < 5;
      return {
        cpu: 10,
        ram: 30,
        disk: 10,
        request_rate: 2,
        latency: isDegraded ? 3000 : 35,
        http_5xx_rate: isDegraded ? 100 : 0,
        pod_restart_count: 0,
        replica_count: 2,
        time_bucket: new Date(sampleMs).toISOString(),
      };
    });

    await TelemetryPipelineService.autoResolveIfRecovered('ecommerce-store-app', CLUSTER_ID, recoveredBatch, ORG_ID);
    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, true);
    assert.strictEqual(finalizedCalls[0].verification.details.status, 'VERIFIED_HEALTHY');
    assert.strictEqual(finalizedCalls[0].verification.details.excluded_pre_action_samples, 5);
  });

  test('RecoveryVerificationService thresholds align with RuleEngine (CPU+Lat gap, 5xx > 5%, RAM > 85%, restart delta)', () => {
    const clean = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 28,
      ram: 52,
      disk: 25,
      latency: 110,
      request_rate: 80,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      is_healthy: true,
      http_health_check: true,
    });
    assert.strictEqual(clean.healthy, true);

    // Gap case 1: CPU 82% + Latency 210ms (Rule 1) must fail recovery instead of waiting for 90%/600ms
    const cpuLatPaired = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 82,
      ram: 45,
      disk: 20,
      latency: 210,
      request_rate: 20,
      http_5xx_rate: 0,
    });
    assert.strictEqual(cpuLatPaired.healthy, false);

    // Gap case 2: CPU 45% + Latency 290ms (Rule 1 latency congestion) must fail recovery
    const latCongestion = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 45,
      ram: 45,
      disk: 20,
      latency: 290,
      request_rate: 20,
      http_5xx_rate: 0,
    });
    assert.strictEqual(latCongestion.healthy, false);

    // Gap case 3: 5xx > 5% at >= 5 req/s must fail recovery
    const err5xxGap = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 30,
      ram: 40,
      disk: 20,
      latency: 120,
      request_rate: 25,
      http_5xx_rate: 7.5,
    });
    assert.strictEqual(err5xxGap.healthy, false);

    // Gap case 4: RAM > 85% on non-DB workload must fail recovery
    const ramGap = RecoveryVerificationService.evaluateSampleHealth(
      { cpu: 30, ram: 87, disk: 20, latency: 90, request_rate: 10, http_5xx_rate: 0 },
      { isDatabaseWorkload: false }
    );
    assert.strictEqual(ramGap.healthy, false);

    // Gap case 5: Any new pod restart inside verification sequence is never excused as an early blip
    const restartSeq: ITelemetrySample[] = Array.from({ length: 8 }, (_, idx) => ({
      cpu: 20,
      ram: 40,
      disk: 15,
      latency: 60,
      request_rate: 15,
      http_5xx_rate: 0,
      pod_restart_count: idx >= 1 ? 1 : 0,
      is_healthy: true,
      http_health_check: true,
    }));
    assert.strictEqual(RecoveryVerificationService.evaluateSequenceRecovery(restartSeq).healthy, false);
  });

  test('verifyPendingActionsOnFallback resolves pending verification after 120s with >= 3 samples and avoids auto-resolving open incidents', async () => {
    const executedSql: string[] = [];
    const finalizedCalls: any[] = [];
    const completed125sAgoMs = Date.now() - 125_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        executedSql.push(sql);
        if (sql.includes('FROM healing_actions h') && sql.includes('AS effective_completed_at')) {
          return {
            rows: [
              {
                id: 'act-scale-fallback-1',
                incident_id: 'inc-scale-fallback-1',
                action_code: 'SCALE_REPLICAS',
                action_result: { agent_status: 'COMPLETED', details: { rollout_settled: false } },
                effective_completed_at: new Date(completed125sAgoMs).toISOString(),
              },
            ],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // Only 4 post-settling samples (>= 3) with Rule-1 congestion (CPU 45%, Latency 310ms), 125s after completion
    const firstPostMs = completed125sAgoMs + 25_000 + 5_000;
    const congestedBatch: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => {
      const sampleMs = firstPostMs + (idx - 8) * 5_000;
      return {
        cpu: 45,
        ram: 48,
        disk: 15,
        request_rate: 25,
        latency: 310,
        http_5xx_rate: 0,
        pod_restart_count: 0,
        replica_count: 3,
        time_bucket: new Date(sampleMs).toISOString(),
      };
    });

    await TelemetryPipelineService.verifyPendingActionsOnFallback('ecommerce-store-app', CLUSTER_ID, congestedBatch, ORG_ID);

    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, false);
    assert.strictEqual(finalizedCalls[0].verification.details.status, 'VERIFICATION_FAILED');
    assert.ok(
      !executedSql.some((q) => q.includes("SET status = 'RESOLVED'")),
      'Fallback verifier must never resolve open incidents when anomalies remain'
    );
  });

  test('evaluatePolicyAndTriggerAutonomousHealing measures cooldown from agent_completed_at without double-counting verification time', async () => {
    const executedSql: string[] = [];

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        executedSql.push(sql);
        if (sql.includes('FROM healing_policies p')) {
          return {
            rows: [
              {
                policy_id: 'pol-scale-1',
                organization_id: ORG_ID,
                policy_name: 'POL-SCALE-OUT-TRAFFIC',
                execution_mode: 'AUTO',
                risk_level: 'LOW',
                confidence_threshold: 0.45,
                cooldown_seconds: 60,
                max_retries: 2,
                requires_approval: false,
                is_active: true,
                environment_id: ENV_ID,
                action_type_id: 'act-type-scale',
                action_code: 'SCALE_REPLICAS',
                action_name: 'SCALE_REPLICAS',
                default_risk_level: 'LOW',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (sql.includes('FROM healing_actions h') && sql.includes('agent_completed_at')) {
          return {
            rows: [{ id: 'recent-verified-scale', execution_status: 'COMPLETED', completed_at: new Date().toISOString() }],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    await TelemetryPipelineService.evaluatePolicyAndTriggerAutonomousHealing(
      {
        incident_id: 'inc-cd-1',
        recommendation_id: 'rec-cd-1',
        environment_id: ENV_ID,
        organization_id: ORG_ID,
        root_cause: { cause: 'CPU saturation', confidence: 0.9, severity: 'HIGH' },
        recommendation: { action: 'SCALE_REPLICAS', reason: 'Scale up', priority: 'HIGH' },
      } as any,
      'ecommerce-store-app'
    );

    const cooldownSql = executedSql.find((q) => q.includes('FROM healing_actions h') && q.includes('JOIN environments e'));
    assert.ok(cooldownSql, 'Expected policy cooldown SQL query');
    assert.match(cooldownSql!, /agent_completed_at/i);
    assert.doesNotMatch(cooldownSql!, /GREATEST\(/i);
    assert.ok(
      !executedSql.some((q) => q.includes('INSERT INTO healing_actions')),
      'Must still block while within agent_completed_at cooldown instead of spawning back-to-back scale-up'
    );
    assert.ok(
      !executedSql.some((q) => q.includes("SET status = 'APPLIED'")),
      'Must not falsely mark recommendation APPLIED when blocked by cooldown'
    );
  });

  test('evaluatePolicyAndTriggerAutonomousHealing prioritizes cluster_safety_guards cooldown_period * 60 over policy cooldown_seconds', async () => {
    const queryCalls: Array<{ sql: string; params: any[] }> = [];

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'query', async (sql: string, params: any[] = []) => {
      if (typeof sql === 'string') {
        queryCalls.push({ sql, params });
        if (sql.includes('FROM healing_policies p')) {
          return {
            rows: [
              {
                policy_id: 'pol-scale-guard',
                organization_id: ORG_ID,
                policy_name: 'POL-SCALE-OUT-TRAFFIC',
                execution_mode: 'AUTO',
                risk_level: 'LOW',
                confidence_threshold: 0.45,
                cooldown_seconds: 60,
                max_retries: 2,
                requires_approval: false,
                is_active: true,
                environment_id: ENV_ID,
                action_type_id: 'act-type-scale',
                action_code: 'SCALE_REPLICAS',
                action_name: 'SCALE_REPLICAS',
                default_risk_level: 'LOW',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (sql.includes('FROM cluster_safety_guards')) {
          return {
            rows: [
              {
                blast_radius_threshold: 45,
                restart_time_window: 15,
                max_restarts: 2,
                approval_timeout: 30,
                cooldown_period: 3,
                global_mode: 'AUTONOMOUS',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (sql.includes('FROM healing_actions h') && sql.includes('agent_completed_at')) {
          return {
            rows: [{ id: 'recent-scale-guard', execution_status: 'COMPLETED', completed_at: new Date().toISOString() }],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    await TelemetryPipelineService.evaluatePolicyAndTriggerAutonomousHealing(
      {
        incident_id: 'inc-cd-guard',
        recommendation_id: 'rec-cd-guard',
        environment_id: ENV_ID,
        organization_id: ORG_ID,
        cluster_id: CLUSTER_ID,
        root_cause: { cause: 'CPU saturation', confidence: 0.9, severity: 'HIGH' },
        recommendation: { action: 'SCALE_REPLICAS', reason: 'Scale up', priority: 'HIGH' },
      } as any,
      'ecommerce-store-app'
    );

    const cooldownCall = queryCalls.find((c) => c.sql.includes('FROM healing_actions h') && c.sql.includes('JOIN environments e'));
    assert.ok(cooldownCall, 'Expected policy cooldown SQL query');
    assert.strictEqual(cooldownCall!.params[2], '180', 'Expected cooldown_period (3m) * 60 = 180s to override policy cooldown_seconds (60s)');
  });

  test('seedDefaultPoliciesForOrg seeds all default policies at 60s and creates org-level cluster_safety_guards', async () => {
    const policyInserts: any[][] = [];
    const guardInserts: any[][] = [];

    const fakeClient = {
      query: async (sql: string, params: any[] = []) => {
        if (sql.includes('FROM healing_action_types')) {
          return {
            rows: [
              { id: 'at-scale', code: 'SCALE_REPLICAS' },
              { id: 'at-restart', code: 'RESTART_POD' },
              { id: 'at-replace', code: 'REPLACE_POD' },
              { id: 'at-block', code: 'BLOCK_IP_TEMP' },
              { id: 'at-drain', code: 'DRAIN_NODE' },
              { id: 'at-clean', code: 'CLEANUP_TEMP_FILES' },
              { id: 'at-roll', code: 'ROLLBACK_DEPLOYMENT' },
            ],
          };
        }
        if (sql.includes('FROM healing_policies WHERE organization_id')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO healing_policies')) {
          policyInserts.push(params);
          return { rows: [{ id: `pol-${policyInserts.length}` }] };
        }
        if (sql.includes('FROM cluster_safety_guards WHERE organization_id')) {
          return { rows: [] };
        }
        if (sql.includes('FROM environments WHERE organization_id')) {
          return { rows: [{ id: ENV_ID }] };
        }
        if (sql.includes('INSERT INTO cluster_safety_guards')) {
          guardInserts.push(params);
          return { rows: [{ id: 'guard-default-1' }] };
        }
        return { rows: [] };
      },
    };

    await HealingActionService.seedDefaultPoliciesForOrg(ORG_ID, 'user-1', fakeClient);

    assert.strictEqual(policyInserts.length, 7);
    const scaleInsert = policyInserts.find((p) => p[2] === 'POL-SCALE-OUT-TRAFFIC');
    const restartInsert = policyInserts.find((p) => p[2] === 'POL-RESTART-CRASHED-POD');
    assert.strictEqual(scaleInsert?.[9], 60, 'POL-SCALE-OUT-TRAFFIC default cooldown_seconds should match 60s');
    assert.strictEqual(restartInsert?.[9], 60, 'POL-RESTART-CRASHED-POD default cooldown_seconds should match 60s');
    assert.strictEqual(guardInserts.length, 1, 'Expected org-level cluster_safety_guards row to be seeded automatically');
    assert.deepStrictEqual(guardInserts[0], [ORG_ID, ENV_ID]);
  });

  test('evaluatePolicyAndTriggerAutonomousHealing blocks action/approval creation when cluster_safety_guards global_mode is AUDIT', async () => {
    const queryCalls: string[] = [];

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        queryCalls.push(sql);
        if (sql.includes('FROM healing_policies p')) {
          return {
            rows: [
              {
                policy_id: 'pol-audit-1',
                organization_id: ORG_ID,
                policy_name: 'POL-SCALE-OUT-TRAFFIC',
                execution_mode: 'AUTO',
                risk_level: 'LOW',
                confidence_threshold: 0.45,
                cooldown_seconds: 60,
                max_retries: 2,
                requires_approval: false,
                is_active: true,
                environment_id: ENV_ID,
                action_type_id: 'act-type-scale',
                action_code: 'SCALE_REPLICAS',
                action_name: 'SCALE_REPLICAS',
                default_risk_level: 'LOW',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (sql.includes('FROM cluster_safety_guards')) {
          return {
            rows: [
              {
                blast_radius_threshold: 45,
                restart_time_window: 15,
                max_restarts: 2,
                approval_timeout: 30,
                cooldown_period: 1,
                global_mode: 'AUDIT',
              },
            ],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    await TelemetryPipelineService.evaluatePolicyAndTriggerAutonomousHealing(
      {
        incident_id: 'inc-audit-1',
        recommendation_id: 'rec-audit-1',
        environment_id: ENV_ID,
        organization_id: ORG_ID,
        cluster_id: CLUSTER_ID,
        root_cause: { cause: 'CPU saturation', confidence: 0.9, severity: 'HIGH' },
        recommendation: { action: 'SCALE_REPLICAS', reason: 'Scale up', priority: 'HIGH' },
      } as any,
      'ecommerce-store-app'
    );

    assert.ok(!queryCalls.some((q) => q.includes('INSERT INTO healing_actions')), 'AUDIT mode must never insert healing_actions');
    assert.ok(!queryCalls.some((q) => q.includes('INSERT INTO approvals')), 'AUDIT mode must never insert HITL approvals');
  });

  test('evaluatePolicyAndTriggerAutonomousHealing routes RESTART_POD to HITL when max_restarts in restart_time_window is reached', async () => {
    const insertedApprovals: any[][] = [];

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'query', async (sql: string, params: any[] = []) => {
      if (typeof sql === 'string') {
        if (sql.includes('FROM healing_policies p')) {
          return {
            rows: [
              {
                policy_id: 'pol-restart-1',
                organization_id: ORG_ID,
                policy_name: 'POL-RESTART-CRASHED-POD',
                execution_mode: 'AUTO',
                risk_level: 'LOW',
                confidence_threshold: 0.55,
                cooldown_seconds: 60,
                max_retries: 2,
                requires_approval: false,
                is_active: true,
                environment_id: ENV_ID,
                action_type_id: 'act-type-restart',
                action_code: 'RESTART_POD',
                action_name: 'RESTART_POD',
                default_risk_level: 'LOW',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (sql.includes('FROM cluster_safety_guards')) {
          return {
            rows: [
              {
                blast_radius_threshold: 45,
                restart_time_window: 15,
                max_restarts: 2,
                approval_timeout: 30,
                cooldown_period: 1,
                global_mode: 'AUTONOMOUS',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (sql.includes("IN ('RESTART_POD', 'REPLACE_POD', 'RESTART_DEPLOYMENT')")) {
          return { rows: [{ cnt: 2 }], rowCount: 1 } as any;
        }
        if (sql.includes('INSERT INTO healing_actions')) {
          return { rows: [{ id: 'hitl-max-restart-1' }] } as any;
        }
        if (sql.includes('INSERT INTO approvals')) {
          insertedApprovals.push(params);
          return { rows: [{ id: 'app-1' }] } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    await TelemetryPipelineService.evaluatePolicyAndTriggerAutonomousHealing(
      {
        incident_id: 'inc-restart-cap',
        recommendation_id: 'rec-restart-cap',
        environment_id: ENV_ID,
        organization_id: ORG_ID,
        cluster_id: CLUSTER_ID,
        root_cause: { cause: 'CrashLoopBackOff', confidence: 0.9, severity: 'HIGH' },
        recommendation: { action: 'RESTART_POD', reason: 'Restart pod', priority: 'HIGH' },
      } as any,
      'ecommerce-store-app'
    );

    assert.strictEqual(insertedApprovals.length, 1, 'Expected HITL approval when max_restarts limit is exceeded');
    assert.match(String(insertedApprovals[0][1]), /Giới hạn khởi động lại/i);
  });

  test('MetricModel.queryNodeMetricsPaginated with skipCount skips COUNT(*) and uses limit+1 for has_more', async () => {
    const executedSql: string[] = [];
    mock.method(pool, 'query', async (sql: string, params: any[] = []) => {
      if (typeof sql === 'string') {
        executedSql.push(sql);
        if (sql.includes('FROM node_metrics nm')) {
          const fakeRows = Array.from({ length: 13 }, (_, idx) => ({
            id: `nm-${idx}`,
            node_name: 'node-1',
            cpu_usage_percent: 40,
          }));
          return { rows: fakeRows, rowCount: fakeRows.length } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    const res = await MetricModel.queryNodeMetricsPaginated({
      clusterId: CLUSTER_ID,
      limit: 12,
      page: 1,
      order: 'desc',
      skipCount: true,
    });

    assert.ok(!executedSql.some((q) => q.includes('COUNT(*)')), 'skipCount=true must skip expensive COUNT(*) scan');
    assert.strictEqual(res.items.length, 12);
    assert.strictEqual(res.pagination.has_more, true);
  });

  test('verifyPendingActionsOnFallback resolves healthy SCALE_REPLICAS in first batch after 12s grace', async () => {
    const finalizedCalls: any[] = [];
    const completed50sAgoMs = Date.now() - 50_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('FROM healing_actions h') && sql.includes('AS effective_completed_at')) {
        return {
          rows: [
            {
              id: 'act-scale-fast-1',
              incident_id: 'inc-scale-fast-1',
              action_code: 'SCALE_REPLICAS',
              action_result: { agent_status: 'COMPLETED', details: { rollout_settled: false } },
              effective_completed_at: new Date(completed50sAgoMs).toISOString(),
            },
          ],
          rowCount: 1,
        } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // 7 clean samples strictly > 12s after completion (50s old action -> completes in 1st batch instead of spilling over 120s)
    const firstPostMs = completed50sAgoMs + 12_000 + 5_000;
    const healthyBatch: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => ({
      cpu: 5,
      ram: 31,
      disk: 12,
      request_rate: 2,
      latency: 10,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      replica_count: 2,
      time_bucket: new Date(firstPostMs + (idx - 5) * 5_000).toISOString(),
    }));

    await TelemetryPipelineService.verifyPendingActionsOnFallback('ecommerce-store-app', CLUSTER_ID, healthyBatch, ORG_ID);

    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, true);
    assert.strictEqual(finalizedCalls[0].verification.details.status, 'VERIFIED_HEALTHY');
    assert.strictEqual(finalizedCalls[0].verification.details.sample_count, 7);
  });

  test('verifyPendingActionsFromSlidingWindow verifies and resolves healthy SCALE_REPLICAS at 45s without waiting for 12/12 batch', async () => {
    const finalizedCalls: any[] = [];
    const executedSql: string[] = [];
    const completed45sAgoMs = Date.now() - 45_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: '46cc7435-0e81-41d5-866e-8d14b35581b5',
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        executedSql.push(sql);
        if (sql.includes("h.execution_status = 'RUNNING'") && sql.includes('LIMIT 1')) {
          return { rows: [{ id: 'act-slide-1' }], rowCount: 1 } as any;
        }
        if (sql.includes('FROM deployments')) {
          return { rows: [{ desired_replicas: 3, available_replicas: 3 }], rowCount: 1 } as any;
        }
        if (sql.includes('FROM healing_actions h') && sql.includes('AS effective_completed_at')) {
          return {
            rows: [
              {
                id: 'act-slide-1',
                incident_id: 'inc-slide-1',
                action_code: 'SCALE_REPLICAS',
                action_result: { agent_status: 'COMPLETED', details: { rollout_settled: true } },
                effective_completed_at: new Date(completed45sAgoMs).toISOString(),
              },
            ],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // 5 clean samples strictly after completedAt + 10s grace (elapsed = 45s >= 45s -> threshold 4 satisfied)
    const firstPostMs = completed45sAgoMs + 10_000 + 5_000;
    const slidingHealthy: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => ({
      cpu: idx < 7 ? 75 : 14,
      ram: 34,
      disk: 12,
      request_rate: idx < 7 ? 90 : 12,
      latency: idx < 7 ? 420 : 28,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      replica_count: idx < 7 ? 2 : 3,
      time_bucket: new Date(firstPostMs + (idx - 7) * 5_000).toISOString(),
    }));

    await TelemetryPipelineService.verifyPendingActionsFromSlidingWindow('ecommerce-store-app', CLUSTER_ID, slidingHealthy, ORG_ID);

    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, true);
    assert.strictEqual(finalizedCalls[0].verification.details.status, 'VERIFIED_HEALTHY');
    assert.strictEqual(finalizedCalls[0].verification.details.sample_count, 5);
    assert.ok(executedSql.some((q) => q.includes("SET status = 'RESOLVED'")), 'Clean sliding verification should resolve open incident');
  });

  test('hasConsecutiveUrgentAnomalies requires 3 consecutive spikes and exempts benign MongoDB cache RAM', () => {
    // 2 spikes -> false (anti-noise)
    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('ecommerce-store-app', [
        { cpu: 20, ram: 40, disk: 10, latency: 50, request_rate: 10, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 85, ram: 40, disk: 10, latency: 320, request_rate: 95, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 88, ram: 40, disk: 10, latency: 350, request_rate: 110, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      false
    );

    // Dip at 2nd point then 2 spikes -> false (not 3 consecutive)
    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('ecommerce-store-app', [
        { cpu: 85, ram: 40, disk: 10, latency: 320, request_rate: 95, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 18, ram: 40, disk: 10, latency: 40, request_rate: 12, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 86, ram: 40, disk: 10, latency: 330, request_rate: 105, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 89, ram: 40, disk: 10, latency: 360, request_rate: 120, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      false
    );

    // 3 consecutive urgent anomalies -> true
    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('ecommerce-store-app', [
        { cpu: 18, ram: 40, disk: 10, latency: 40, request_rate: 12, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 68, ram: 42, disk: 10, latency: 520, request_rate: 85, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 75, ram: 44, disk: 10, latency: 610, request_rate: 120, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 82, ram: 46, disk: 10, latency: 720, request_rate: 145, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      true
    );

    // Benign MongoDB high cache RAM (96%) without restarts -> false
    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('mongodb', [
        { cpu: 12, ram: 96, disk: 20, latency: 15, request_rate: 8, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 14, ram: 96, disk: 20, latency: 18, request_rate: 9, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 13, ram: 96, disk: 20, latency: 16, request_rate: 8, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      false
    );
  });

  test('canFastTriggerService blocks when a healing action is RUNNING and allows when clear', async () => {
    let hasRunning = true;
    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: '46cc7435-0e81-41d5-866e-8d14b35581b5',
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string' && sql.includes("h.execution_status::text = 'RUNNING'")) {
        return { rows: hasRunning ? [{ id: 'act-running-1' }] : [], rowCount: hasRunning ? 1 : 0 } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    const key = `${ORG_ID}:${CLUSTER_ID}:ecommerce-store-app`;
    assert.strictEqual(
      await TelemetryPipelineService.canFastTriggerService('ecommerce-store-app', key, CLUSTER_ID, ORG_ID, Date.now()),
      false,
      'Must block Fast-Trigger while an action is RUNNING / awaiting post-action verification'
    );

    hasRunning = false;
    assert.strictEqual(
      await TelemetryPipelineService.canFastTriggerService('ecommerce-store-app', key, CLUSTER_ID, ORG_ID, Date.now()),
      true,
      'Should allow Fast-Trigger when no action is RUNNING and cooldown/lock are clear'
    );

    assert.strictEqual(
      await TelemetryPipelineService.canFastTriggerService('coredns', `${ORG_ID}:${CLUSTER_ID}:coredns`, CLUSTER_ID, ORG_ID, Date.now()),
      false,
      'Must never Fast-Trigger on control-plane infrastructure workloads'
    );
  });

  test('Rule 2 (Traffic Surge) ignores healthy/light load and triggers at > 60 req/s with heavy strain', () => {
    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('ecommerce-store-app', [
        { cpu: 45, ram: 35, disk: 12, latency: 443, request_rate: 45, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 30, ram: 35, disk: 12, latency: 78, request_rate: 155, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 29, ram: 35, disk: 12, latency: 74, request_rate: 156, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      false
    );

    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('ecommerce-store-app', [
        { cpu: 30, ram: 35, disk: 12, latency: 620, request_rate: 65, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 30, ram: 35, disk: 12, latency: 640, request_rate: 66, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 30, ram: 35, disk: 12, latency: 630, request_rate: 65, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      true
    );

    assert.strictEqual(
      TelemetryPipelineService.hasConsecutiveUrgentAnomalies('ecommerce-store-app', [
        { cpu: 78, ram: 35, disk: 12, latency: 74, request_rate: 62, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 76, ram: 35, disk: 12, latency: 76, request_rate: 65, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
        { cpu: 77, ram: 35, disk: 12, latency: 74, request_rate: 61, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ]),
      true
    );
  });

  test('RecoveryVerificationService ignores isolated <3000ms latency blip when idle (<5 req/s, CPU <30%, 0 5xx) while failing active-load >=350ms', () => {
    const idleDrainBlip = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 9.98,
      ram: 43.5,
      disk: 12.9,
      latency: 1272,
      request_rate: 0.8,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      is_healthy: true,
      http_health_check: true,
    });
    assert.strictEqual(idleDrainBlip.healthy, true);

    const idleHardHang = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 10,
      ram: 43,
      disk: 12,
      latency: 3200,
      request_rate: 0.8,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      is_healthy: true,
      http_health_check: true,
    });
    assert.strictEqual(idleHardHang.healthy, false);

    const activeLoadLatency = RecoveryVerificationService.evaluateSampleHealth({
      cpu: 28,
      ram: 43,
      disk: 12,
      latency: 450,
      request_rate: 12,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      is_healthy: true,
      http_health_check: true,
    });
    assert.strictEqual(activeLoadLatency.healthy, false);
  });

  test('autoResolveIfRecovered defers instead of false-failing at 46s when trailing samples already recovered from 100% RAM', async () => {
    const finalizedCalls: any[] = [];
    const executedSql: string[] = [];
    const completed46sAgoMs = Date.now() - 46_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: '46cc7435-0e81-41d5-866e-8d14b35581b5',
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });
    mock.method(pool, 'connect', async () => ({
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => {},
    }));
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        executedSql.push(sql);
        if (sql.includes('FROM healing_actions h') && sql.includes('AS effective_completed_at')) {
          return {
            rows: [
              {
                id: 'act-replace-oom-1',
                incident_id: 'inc-replace-oom-1',
                action_code: 'REPLACE_POD',
                action_result: { agent_status: 'COMPLETED', details: { rollout_settled: true } },
                effective_completed_at: new Date(completed46sAgoMs).toISOString(),
              },
            ],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // 6 post-cutoff samples: first 3 draining sibling pod RAM 100%, last 3 already clean at 45.38%
    const firstPostMs = completed46sAgoMs + 10_000 + 4_000;
    const settlingTailBatch: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => {
      const sampleMs = firstPostMs + (idx - 6) * 5_000;
      const isTailClean = idx >= 9;
      return {
        cpu: isTailClean ? 5.85 : 28.9,
        ram: isTailClean ? 45.38 : 100,
        disk: 12,
        request_rate: 0.4,
        latency: isTailClean ? 4.3 : 46.3,
        http_5xx_rate: 0,
        pod_restart_count: 1,
        replica_count: 2,
        time_bucket: new Date(sampleMs).toISOString(),
      };
    });

    await TelemetryPipelineService.autoResolveIfRecovered('testagent4-store-app', CLUSTER_ID, settlingTailBatch, ORG_ID);
    assert.strictEqual(
      finalizedCalls.length,
      0,
      'Must defer rather than stamp VERIFICATION_FAILED when trailing 3 samples have already stabilized cleanly'
    );

    // Next batch arrives with 6 clean post-settling samples -> PASSES VERIFIED_HEALTHY and closes incident
    const settledBatch: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => ({
      cpu: 4.5,
      ram: 45.2,
      disk: 12,
      request_rate: 0.4,
      latency: 6.2,
      http_5xx_rate: 0,
      pod_restart_count: 1,
      replica_count: 2,
      time_bucket: new Date(firstPostMs + (idx + 6) * 5_000).toISOString(),
    }));
    await TelemetryPipelineService.autoResolveIfRecovered('testagent4-store-app', CLUSTER_ID, settledBatch, ORG_ID);
    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, true);
    assert.ok(executedSql.some((q) => q.includes("SET status = 'RESOLVED'")));
  });

  test('autoResolveIfRecovered unlocks failure cooldown after 3 consecutive sustained clean 12-point batches post-failure', async () => {
    const executedParams: any[] = [];
    const baseMs = Date.now() + 60_000; // Distinct forward non-overlapping batches
    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'connect', async () => ({
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => {},
    }));
    mock.method(pool, 'query', async (sql: string, values?: any[]) => {
      if (typeof sql === 'string' && sql.includes('UPDATE incidents i') && sql.includes("SET status = 'RESOLVED'")) {
        const isSustainedCall = Array.isArray(values) && values.length === 6;
        executedParams.push({ isSustainedCall, values });
        if (isSustainedCall) {
          return {
            rows: [{ id: 'inc-sustained-unlock', title: 'Tràn RAM on testagent4-store-app', target_name: 'testagent4-store-app' }],
            rowCount: 1,
          } as any;
        }
        // Simulate 15m failure cooldown still blocking the default single-batch query
        return { rows: [], rowCount: 0 } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    const mkCleanBatch = (offsetBatchIdx: number): ITelemetrySample[] =>
      Array.from({ length: 12 }, (_, idx) => ({
        cpu: 3.2,
        ram: 45.1,
        disk: 12,
        request_rate: 0.4,
        latency: 5.0,
        http_5xx_rate: 0,
        pod_restart_count: 0,
        replica_count: 2,
        time_bucket: new Date(baseMs + offsetBatchIdx * 65_000 + idx * 5_000).toISOString(),
      }));

    // Batch 1 & 2 stay locked by 15m guard
    await TelemetryPipelineService.autoResolveIfRecovered('sustained-svc-test', CLUSTER_ID, mkCleanBatch(0), ORG_ID);
    await TelemetryPipelineService.autoResolveIfRecovered('sustained-svc-test', CLUSTER_ID, mkCleanBatch(1), ORG_ID);
    assert.strictEqual(executedParams.some((c) => c.isSustainedCall), false);

    // Batch 3 (~3m sustained unbroken recovery) triggers sustained unlock query using batch #1 start timestamp
    await TelemetryPipelineService.autoResolveIfRecovered('sustained-svc-test', CLUSTER_ID, mkCleanBatch(2), ORG_ID);
    const sustainedCalls = executedParams.filter((c) => c.isSustainedCall);
    assert.strictEqual(sustainedCalls.length, 1);
    assert.strictEqual(sustainedCalls[0].values[5], new Date(baseMs).toISOString());
  });

  test('verifyPendingActionsFromSlidingWindow triggers immediate Re-RCA on 12 sliding points when SCALE_REPLICAS fails verification', async () => {
    const finalizedCalls: any[] = [];
    const evalCalls: any[] = [];
    const completed48sAgoMs = Date.now() - 48_000;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: '46cc7435-0e81-41d5-866e-8d14b35581b5',
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(HealingActionModel, 'finalizeRecoveryVerificationOutcome', async (id: string, verification: any) => {
      finalizedCalls.push({ id, verification });
      return { id };
    });
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') {
        if (sql.includes("h.execution_status = 'RUNNING'") && sql.includes('LIMIT 1')) {
          return { rows: [{ id: 'act-slide-fail-1' }], rowCount: 1 } as any;
        }
        if (sql.includes('FROM deployments')) {
          return { rows: [{ desired_replicas: 3, available_replicas: 3 }], rowCount: 1 } as any;
        }
        if (sql.includes('FROM healing_actions h') && sql.includes('AS effective_completed_at')) {
          if (finalizedCalls.length > 0) {
            return { rows: [], rowCount: 0 } as any;
          }
          return {
            rows: [
              {
                id: 'act-slide-fail-1',
                incident_id: 'inc-slide-fail-1',
                action_code: 'SCALE_REPLICAS',
                action_result: { agent_status: 'COMPLETED', details: { rollout_settled: false } },
                effective_completed_at: new Date(completed48sAgoMs).toISOString(),
              },
            ],
            rowCount: 1,
          } as any;
        }
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // Post-settling window (> completed + 12s grace): earlier samples congested (CPU 71%, Latency 266ms),
    // tail sample CPU 71% / Latency 260ms so tail recovery doesn't defer past 45s.
    const firstPostMs = completed48sAgoMs + 12_000 + 5_000;
    const slidingDegraded: ITelemetrySample[] = Array.from({ length: 12 }, (_, idx) => ({
      cpu: 71,
      ram: 35,
      disk: 12,
      request_rate: 104,
      latency: idx < 5 ? 70 : 266,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      replica_count: 3,
      time_bucket: new Date(firstPostMs + (idx - 5) * 5_000).toISOString(),
    }));

    mock.method(TelemetryBufferService, 'getDisplayPoints', async () => slidingDegraded as any);
    mock.method(TelemetryAggregatorService, 'evaluateAndDiagnoseService', async (svc: string, opts: any) => {
      evalCalls.push({ svc, len: opts?.providedSequence?.length, autoTriggerRca: opts?.autoTriggerRca });
      return {
        service_id: svc,
        evaluated_at: new Date().toISOString(),
        rca_triggered: false,
      } as any;
    });

    await TelemetryPipelineService.verifyPendingActionsFromSlidingWindow('ecommerce-store-app', CLUSTER_ID, slidingDegraded, ORG_ID);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.strictEqual(finalizedCalls.length, 1);
    assert.strictEqual(finalizedCalls[0].verification.verified, false);
    assert.strictEqual(finalizedCalls[0].verification.details.status, 'VERIFICATION_FAILED');
    assert.strictEqual(evalCalls.length, 1, 'Expected immediate Re-RCA invocation right after FAILED verification');
    assert.strictEqual(evalCalls[0].len, 12);
    assert.strictEqual(evalCalls[0].autoTriggerRca, true);
  });

  test('tumbling 12/12 batch runs pre-RCA pending verification before calling evaluateAndDiagnoseService', async () => {
    const order: string[] = [];
    const baseMs = Date.now() + 300_000;
    const twelvePoints = Array.from({ length: 12 }, (_, idx) => ({
      cpu: 72,
      ram: 36,
      disk: 12,
      request_rate: 105,
      latency: 265,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      replica_count: 3,
      time_bucket: new Date(baseMs + idx * 5_000).toISOString(),
    }));

    mock.method(TelemetryBufferService, 'getDisplayPoints', async () => twelvePoints as any);
    mock.method(TelemetryBufferService, 'getFreshBatch', async () => ({
      organizationId: ORG_ID,
      clusterId: CLUSTER_ID,
      points: twelvePoints,
      latestTimeBucket: new Date(baseMs + 11 * 5_000),
    }) as any);
    mock.method(TelemetryPipelineService, 'verifyPendingActionsOnFallback', async () => {
      order.push('pre_rca_verify');
    });
    mock.method(TelemetryAggregatorService, 'evaluateAndDiagnoseService', async () => {
      order.push('evaluate_and_diagnose');
      return {
        service_id: 'pre-verify-order-svc',
        evaluated_at: new Date().toISOString(),
        rca_triggered: false,
        rule_evaluation: { anomalies: ['CPU_LATENCY_SATURATION'], requires_rca: true },
      } as any;
    });

    await TelemetryPipelineService.processServiceBatch('pre-verify-order-svc', ORG_ID, CLUSTER_ID);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.deepStrictEqual(order.slice(0, 2), ['pre_rca_verify', 'evaluate_and_diagnose']);
  });

  test('passesLoadBurstAntiFlapping blocks 3-point (<15s) pure load spikes while allowing 4-point (20s) surges and 3-point hard 5xx faults', () => {
    const threePointLoadSpike = [
      { cpu: 78, ram: 35, disk: 12, latency: 74, request_rate: 68, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 82, ram: 35, disk: 12, latency: 620, request_rate: 85, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 84, ram: 35, disk: 12, latency: 41, request_rate: 69, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
    ];
    assert.strictEqual(
      TelemetryPipelineService.passesLoadBurstAntiFlapping('testagent4-store-app', threePointLoadSpike),
      false
    );

    const fourPointSustainedLoad = [
      { cpu: 80, ram: 35, disk: 12, latency: 610, request_rate: 88, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      ...threePointLoadSpike,
    ];
    assert.strictEqual(
      TelemetryPipelineService.passesLoadBurstAntiFlapping('testagent4-store-app', fourPointSustainedLoad),
      true
    );

    const threePointHardFault = [
      { cpu: 30, ram: 40, disk: 12, latency: 120, request_rate: 20, http_5xx_rate: 12, pod_restart_count: 0, replica_count: 2 },
      { cpu: 32, ram: 40, disk: 12, latency: 130, request_rate: 22, http_5xx_rate: 18, pod_restart_count: 0, replica_count: 2 },
      { cpu: 31, ram: 40, disk: 12, latency: 125, request_rate: 21, http_5xx_rate: 15, pod_restart_count: 0, replica_count: 2 },
    ];
    assert.strictEqual(
      TelemetryPipelineService.passesLoadBurstAntiFlapping('testagent4-store-app', threePointHardFault),
      true
    );

    // Exact 60.0 req/s alternating with 75 req/s + CPU > 75% must pass 4-point confirmation cleanly
    const exact60Oscillating = [
      { cpu: 78, ram: 12, disk: 40, latency: 3, request_rate: 75, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 79, ram: 12, disk: 40, latency: 3, request_rate: 60, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 82, ram: 12, disk: 40, latency: 3, request_rate: 75, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 88.5, ram: 12, disk: 40, latency: 2.2, request_rate: 60, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
    ];
    assert.strictEqual(
      TelemetryPipelineService.passesLoadBurstAntiFlapping('computernat-web', exact60Oscillating),
      true
    );

    // 3 of 4 points violating ending on an active violation (even if step 2 dipped briefly to 55 rps) triggers Fast-Trigger
    const oscillatingThreeOfFour = [
      { cpu: 78, ram: 12, disk: 40, latency: 3, request_rate: 75, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 76, ram: 12, disk: 40, latency: 3, request_rate: 55, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 80, ram: 12, disk: 40, latency: 3, request_rate: 75, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      { cpu: 86, ram: 12, disk: 40, latency: 2, request_rate: 75, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
    ];
    assert.strictEqual(
      TelemetryPipelineService.passesLoadBurstAntiFlapping('computernat-web', oscillatingThreeOfFour),
      true
    );
  });

  test('autoResolveIfRecovered preserves clean streak when resolving another unlocked incident and scale-down cycle advances recovery', async () => {
    const executedParams: any[] = [];
    const baseMs = Date.now() + 500_000;
    let batchIdxCall = 0;

    mock.method(WorkloadModel, 'resolveK8sTarget', async (svc: string) => ({
      targetName: svc,
      workloadId: null,
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    mock.method(pool, 'connect', async () => ({
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => {},
    }));
    mock.method(pool, 'query', async (sql: string, values?: any[]) => {
      if (typeof sql === 'string' && sql.includes('UPDATE incidents i') && sql.includes("SET status = 'RESOLVED'")) {
        const isSustainedCall = Array.isArray(values) && values.length === 6;
        executedParams.push({ isSustainedCall, values });
        if (isSustainedCall) {
          return {
            rows: [{ id: 'inc-locked-oom', title: 'Tràn RAM on testagent4-store-app', target_name: 'testagent4-store-app' }],
            rowCount: 1,
          } as any;
        }
        batchIdxCall += 1;
        // On Batch 1, another unlocked SCALE_DOWN_CANDIDATE incident resolves; must not reset inc-locked-oom's streak
        if (batchIdxCall === 1) {
          return {
            rows: [{ id: 'inc-scale-down-other', title: 'Tài nguyên làm việc dư thừa on testagent4-store-app', target_name: 'testagent4-store-app' }],
            rowCount: 1,
          } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    const mkCleanBatch = (offsetIdx: number): ITelemetrySample[] =>
      Array.from({ length: 12 }, (_, idx) => ({
        cpu: 4.0,
        ram: 38.0,
        disk: 12,
        request_rate: 0.4,
        latency: 5.0,
        http_5xx_rate: 0,
        pod_restart_count: 0,
        replica_count: 2,
        time_bucket: new Date(baseMs + offsetIdx * 65_000 + idx * 5_000).toISOString(),
      }));

    // Simulate Cycle 1 via tumbling 12/12 batch where surplus scale-down RCA triggered on an idle healthy workload
    mock.method(TelemetryBufferService, 'getDisplayPoints', async () => mkCleanBatch(0) as any);
    mock.method(TelemetryBufferService, 'getFreshBatch', async () => ({
      organizationId: ORG_ID,
      clusterId: CLUSTER_ID,
      points: mkCleanBatch(0),
      latestTimeBucket: new Date(baseMs + 11 * 5_000),
    }) as any);
    mock.method(TelemetryPipelineService, 'verifyPendingActionsOnFallback', async () => {});
    mock.method(TelemetryAggregatorService, 'evaluateAndDiagnoseService', async () => ({
      service_id: 'streak-keep-svc',
      evaluated_at: new Date().toISOString(),
      rca_triggered: true,
      rca_trigger_reason: 'SRE Policy detected surplus replicas (3 > min 2) with sustained idle load',
      rule_evaluation: { anomalies: [], requires_rca: false },
      rca_diagnosis: null,
    }) as any);

    await TelemetryPipelineService.processServiceBatch('streak-keep-svc', ORG_ID, CLUSTER_ID);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await TelemetryPipelineService.autoResolveIfRecovered('streak-keep-svc', CLUSTER_ID, mkCleanBatch(1), ORG_ID);
    assert.strictEqual(executedParams.some((c) => c.isSustainedCall), false);

    // Cycle 3 must reach sustained streak >= 3 using Cycle 1 start timestamp and unlock inc-locked-oom
    await TelemetryPipelineService.autoResolveIfRecovered('streak-keep-svc', CLUSTER_ID, mkCleanBatch(2), ORG_ID);
    const sustainedCalls = executedParams.filter((c) => c.isSustainedCall);
    assert.strictEqual(sustainedCalls.length, 1);
    assert.strictEqual(sustainedCalls[0].values[5], new Date(baseMs).toISOString());
  });
});
