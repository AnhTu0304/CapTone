import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  RISK_AGENT_MAP,
  RULE_AGENT_MAP,
  getBranchedActions,
  getBranchedContextAgents,
  getBranchedRootCauses,
  getPolicyBranchMeta,
  normalizeActionCodeForBranch,
  normalizeCauseCodeFromText,
} from './BranchedPipelineCatalog';
import TelemetryHubChart from './TelemetryHubChart';

export const buildD2BranchesState = (expandAll) => ({
  telemetry: Boolean(expandAll),
  rule: Boolean(expandAll),
  risks: Boolean(expandAll),
  causes: Boolean(expandAll),
  actions: Boolean(expandAll),
});

export const Diagram2BranchControls = ({
  allExpanded = false,
  onToggleAll,
  isSimulating = false,
  onBackToLive,
  compact = false,
}) => {
  const { t } = useTranslation('dashboard');
  return (
  <>
    <button
      type="button"
      data-testid="d2-toggle-all-btn"
      onClick={() => onToggleAll && onToggleAll(!allExpanded)}
      style={{
        pointerEvents: 'auto',
        padding: compact ? '4px 10px' : '6px 12px',
        borderRadius: compact ? '7px' : '8px',
        border: '1px solid #93C5FD',
        backgroundColor: allExpanded ? '#2563EB' : '#EFF6FF',
        color: allExpanded ? '#FFFFFF' : '#1D4ED8',
        fontSize: compact ? '0.6875rem' : '0.72rem',
        fontWeight: 700,
        cursor: 'pointer',
        boxShadow: compact ? 'none' : '0 3px 10px rgba(15, 23, 42, 0.06)',
        whiteSpace: 'nowrap',
      }}
    >
      {allExpanded ? t('pipeline.branched.collapseAll') : t('pipeline.branched.expandAll')}
    </button>
    {isSimulating && onBackToLive && (
      <button
        type="button"
        data-testid="d2-back-to-live-btn"
        onClick={onBackToLive}
        style={{
          pointerEvents: 'auto',
          padding: compact ? '4px 10px' : '6px 12px',
          borderRadius: compact ? '7px' : '8px',
          border: '1px solid #7C3AED',
          backgroundColor: '#7C3AED',
          color: '#FFFFFF',
          fontSize: compact ? '0.6875rem' : '0.72rem',
          fontWeight: 700,
          cursor: 'pointer',
          boxShadow: compact ? 'none' : '0 3px 10px rgba(124, 58, 237, 0.18)',
          whiteSpace: 'nowrap',
        }}
      >
        {t('pipeline.branched.backToLive')}
      </button>
    )}
  </>
  );
};

/**
 * BranchedPipelineSection (Sơ đồ 2 — Kiến trúc Toàn Luồng 00 Service → 07 Hậu Kiểm)
 * Cách A: Khối 00 Target Service nối 3 luồng thu thập thực tế (Metrics/Probe → 01, LogsCollector → Log Agent, EventsCollector → K8s Event Agent)
 * → Rule Engine 6 Luật Hàng Ngang & 02 AI Hub → 03 7 Đầu Rủi Ro → 04A 4 Agent Độc Lập → 04B 16 Nguyên Nhân Gốc → 05 Policy → 06A 10 Action → 06B 3 Cổng K8s → 07 Hậu Kiểm 60s.
 */
export const BranchedPipelineSection = ({
  topOffset = 18,
  canvasWidth = 4090,
  selectedService = 'service',
  isAgentConnected = true,
  liveMetrics = {},
  riskProbabilities = {},
  ruleEngineChecks = [],
  latestIncident = null,
  lastResolvedIncident = null,
  openServiceIncidentsCount = 0,
  latestRecommendation = null,
  latestAutoAction = null,
  latestHitlApproval = null,
  isCircuitBreakerTripped = false,
  isBenignDbCacheState = false,
  isVerifyingInProgress = false,
  isRcaActive = false,
  isAutoActionActive = false,
  isHitlActive = false,
  isAuditActive = false,
  actionTimeline = [],
  recoveryStats = {},
  pipelineContext = null,
  podCount = 1,
  currentActiveStep = 12,
  totalSteps = 12,
  metricConfigs = [],
  riskNodes = [],
  effectiveTimesteps = [],
  chartMaxY = 100,
  activeSweepIdx = 0,
  currentStepLabel = 'T1',
  selectedMetricKey = null,
  onSelectMetricKey,
  onCycleMetricKey,
  prediction = null,
  rawRiskScore = 0,
  isPredictionHealthy = true,
  isRiskDetected = false,
  isScaleDownOptimization = false,
  topRiskEval = null,
  isTelemetryExpanded = false,
  isRuleExpanded = false,
  isRisksExpanded = false,
  isCausesExpanded = false,
  isActionsExpanded = false,
  onToggleTelemetry,
  onToggleRule,
  onToggleRisks,
  onToggleCauses,
  onToggleActions,
  simulatedCauseCode = null,
  onSelectSimulatedCause,
  verifyOutcomeMode = 'auto',
  onChangeVerifyOutcome,
  activeInspectorId = null,
  onInspectAgent = null,
  onHoverAgent = null,
  onLeaveAgent = null,
}) => {
  const { t } = useTranslation('dashboard');
  const branchedContextAgents = useMemo(() => getBranchedContextAgents(t), [t]);
  const branchedRootCauses = useMemo(() => getBranchedRootCauses(t), [t]);
  const branchedActions = useMemo(() => getBranchedActions(t), [t]);
  const policyBranchMeta = useMemo(() => getPolicyBranchMeta(t), [t]);

  const isSimulating = Boolean(simulatedCauseCode);
  const liveCpuVal = parseFloat(liveMetrics.cpu?.latest) || 0;
  const liveRamVal = parseFloat(liveMetrics.ram?.latest) || 0;
  const liveLatVal = parseFloat(liveMetrics.latency?.latest) || 0;
  const liveReqVal = parseFloat(liveMetrics.request_rate?.latest) || 0;
  const live5xxVal = parseFloat(liveMetrics.http_5xx_rate?.latest) || 0;
  const liveRestartsNum = Number(liveMetrics.pod_restart_count?.latest || 0);

  // ==========================================
  // 1. XÁC ĐỊNH LUỒNG ĐANG CHẠY (MÔ PHỎNG HOẶC DỮ LIỆU THỰC LIVE)
  // ==========================================
  const baseFlow = useMemo(() => {
    const emptyFlow = {
      isFlowActive: false,
      isSimulated: false,
      isGatheringRcaContext: false,
      activeCauseObj: null,
      activeActionObj: null,
      secondaryActionObj: null,
      activeMetrics: new Set(),
      activeRules: new Set(),
      activeRisks: new Set(),
      activeAgents: new Set(),
      policyBranch: null,
      policyReasonVi: t('pipeline.branched.stablePrompt'),
      liveModeLabel: isAgentConnected ? t('pipeline.branched.liveStable') : t('pipeline.branched.agentDisconnected'),
    };

    if (simulatedCauseCode) {
      const causeObj = branchedRootCauses.find((c) => c.code === simulatedCauseCode);
      if (causeObj) {
        const actionObj = branchedActions.find((a) => a.code === causeObj.primaryActionCode) || branchedActions[9];
        const secondaryObj = causeObj.secondaryActionCode
          ? branchedActions.find((a) => a.code === causeObj.secondaryActionCode) || null
          : null;
        return {
          isFlowActive: true,
          isSimulated: true,
          isGatheringRcaContext: false,
          activeCauseObj: causeObj,
          activeActionObj: actionObj,
          secondaryActionObj: secondaryObj,
          activeMetrics: new Set(causeObj.triggerMetrics || []),
          activeRules: new Set(causeObj.triggerRules || []),
          activeRisks: new Set(causeObj.triggerRisks || []),
          activeAgents: new Set(causeObj.agents || ['metrics', 'log', 'k8s_event', 'history']),
          policyBranch: causeObj.policyBranch || actionObj.defaultBranch || 'AUTO',
          policyReasonVi: causeObj.policyReasonVi,
          liveModeLabel: t('pipeline.branched.simModeLabel', { cause: causeObj.shortLabelVi, action: actionObj.code }),
        };
      }
    }

    if (!isAgentConnected) {
      return emptyFlow;
    }

    const liveWarnMetrics = new Set(
      Object.entries(liveMetrics || {})
        .filter(([, val]) => Boolean(val?.isWarning))
        .map(([k]) => k)
    );
    const liveTriggeredRules = new Set(
      (ruleEngineChecks || []).filter((r) => r.triggered).map((r) => r.id)
    );
    const liveTriggeredRisks = new Set(
      Object.entries(riskProbabilities || {})
        .filter(([, val]) => Boolean(val?.isTriggered))
        .map(([k]) => k)
    );

    // Chỉ bật luồng RCA -> Action -> Gate khi Backend thực sự có Sự cố OPEN / Phê duyệt HITL / Thực thi AUTO / Ngắt mạch AUDIT.
    // Khi chỉ mới có cảnh báo GRU/Rule sớm (chưa mở Incident hoặc Action), giữ Stage 04B-07 ở trạng thái chờ giống Sơ đồ 1.
    const hasLiveRiskOrRuleSignal =
      isRcaActive ||
      liveTriggeredRules.size > 0 ||
      liveTriggeredRisks.size > 0;

    const hasBackedFlow =
      Boolean(latestIncident) ||
      openServiceIncidentsCount > 0 ||
      isBenignDbCacheState ||
      isHitlActive ||
      isAutoActionActive ||
      isAuditActive ||
      isCircuitBreakerTripped;

    if (!hasBackedFlow) {
      if (hasLiveRiskOrRuleSignal) {
        return {
          ...emptyFlow,
          isGatheringRcaContext: true,
          activeMetrics: liveWarnMetrics,
          activeRules: liveTriggeredRules,
          activeRisks: liveTriggeredRisks,
          policyReasonVi: t('pipeline.branched.gatheringRcaReason'),
          liveModeLabel: t('pipeline.branched.gatheringRcaBadge'),
        };
      }
      return emptyFlow;
    }

    let detectedCauseCode = null;
    if (isBenignDbCacheState) {
      detectedCauseCode = 'database_cache_utilization';
    } else if (latestIncident) {
      const rawIncCause =
        normalizeCauseCodeFromText(latestIncident.cause) ||
        normalizeCauseCodeFromText(latestIncident.root_cause) ||
        normalizeCauseCodeFromText(latestIncident.title);
      const rawRecCause = normalizeCauseCodeFromText(latestRecommendation?.root_cause_type);
      detectedCauseCode =
        (!(isCircuitBreakerTripped || isAuditActive) && (!rawIncCause || rawIncCause === 'unknown') && rawRecCause
          ? rawRecCause
          : rawIncCause) || 'unknown';
    } else if (liveTriggeredRisks.has('OOM')) {
      detectedCauseCode = 'memory_exhaustion';
    } else if (liveTriggeredRisks.has('DISK_FULL') || liveTriggeredRules.has('R6')) {
      detectedCauseCode = 'storage_exhaustion';
    } else if (liveTriggeredRisks.has('CPU_OVERLOAD') || liveTriggeredRules.has('R1')) {
      detectedCauseCode = 'cpu_saturation';
    } else if (liveTriggeredRisks.has('TRAFFIC_OVERLOAD') || liveTriggeredRules.has('R2')) {
      detectedCauseCode = 'traffic_overload';
    } else if (liveTriggeredRisks.has('HTTP_5XX_SPIKE') || liveTriggeredRules.has('R4')) {
      detectedCauseCode = 'application_failure';
    } else if (liveTriggeredRules.has('R5')) {
      detectedCauseCode = 'unstable_pod';
    } else if (liveTriggeredRisks.has('SCALE_DOWN_CANDIDATE')) {
      detectedCauseCode = 'underutilized';
    } else {
      detectedCauseCode = 'unknown';
    }

    const causeObj =
      branchedRootCauses.find((c) => c.code === detectedCauseCode) ||
      branchedRootCauses[branchedRootCauses.length - 1];

    const hitlRawAction =
      latestHitlApproval &&
      (latestHitlApproval.action_type_code || latestHitlApproval.action_code || latestHitlApproval.action_name);
    const autoRawAction =
      latestAutoAction &&
      (latestAutoAction.display_action_name ||
        latestAutoAction.action_type_code ||
        latestAutoAction.action_code ||
        latestAutoAction.action_name);
    const recRawAction =
      latestRecommendation &&
      (latestRecommendation.action || latestRecommendation.action_code || latestRecommendation.recommendation);

    const recNormCode = normalizeActionCodeForBranch(recRawAction);
    const autoNormCode = normalizeActionCodeForBranch(autoRawAction);
    const hitlNormCode = normalizeActionCodeForBranch(hitlRawAction);

    // Đồng bộ 100% thứ tự ưu tiên cổng điều phối như Sơ đồ 1: HITL -> Audit/CircuitBreaker -> AUTO -> Recommendation
    let normalizedActCode = causeObj.primaryActionCode;
    let liveBranch = causeObj.policyBranch;

    if (isHitlActive) {
      normalizedActCode = hitlNormCode || recNormCode || causeObj.primaryActionCode;
      liveBranch = 'HITL';
    } else if (isAuditActive || isCircuitBreakerTripped) {
      normalizedActCode = 'NO_ACTION';
      liveBranch = 'AUDIT';
    } else if (isAutoActionActive) {
      normalizedActCode = autoNormCode || recNormCode || causeObj.primaryActionCode;
      liveBranch = normalizedActCode === 'NO_ACTION' ? 'AUDIT' : 'AUTO';
    } else {
      normalizedActCode = recNormCode || causeObj.primaryActionCode || autoNormCode || 'NO_ACTION';
      liveBranch =
        normalizedActCode === 'NO_ACTION'
          ? 'AUDIT'
          : branchedActions.find((a) => a.code === normalizedActCode)?.defaultBranch || causeObj.policyBranch;
    }

    const actionObj = branchedActions.find((a) => a.code === normalizedActCode) || branchedActions[9];

    const secondaryObj = causeObj.secondaryActionCode
      ? branchedActions.find((a) => a.code === causeObj.secondaryActionCode) || null
      : null;

    // Tránh hiển thị mô tả cũ của Scale Down khi hành động hiện tại là NO_ACTION / Ngắt mạch
    const rawRecReason = String(latestRecommendation?.reasoning || latestRecommendation?.reason || '').trim();
    const isStaleScaleReasonOnNoAction =
      actionObj.code === 'NO_ACTION' &&
      /scale|replica|thu hẹp|tăng bản sao/i.test(rawRecReason) &&
      !/ngắt mạch|circuit|an toàn|no_action|unknown/i.test(rawRecReason);
    const resolvedLiveReasonVi =
      rawRecReason && !isStaleScaleReasonOnNoAction && (!recNormCode || recNormCode === actionObj.code)
        ? rawRecReason
        : isCircuitBreakerTripped || isAuditActive
          ? t('pipeline.branched.auditHaltedReason')
          : causeObj.policyReasonVi;

    // Kiểm tra bằng chứng thực tế của từng Agent (không gắn nhãn "Có bằng chứng" nếu Agent báo 0 lỗi / không bất thường)
    const logSubLower = String(pipelineContext?.rcaAgentsSummary?.logSub || '').toLowerCase();
    const k8sSubLower = String(pipelineContext?.rcaAgentsSummary?.k8sEventSub || '').toLowerCase();
    const historySubLower = String(pipelineContext?.rcaAgentsSummary?.historySub || '').toLowerCase();
    const hasSimilarHistoryMatch =
      /(?:ca tương tự|similar)/i.test(historySubLower) && !/^0\s/.test(historySubLower);
    const liveActiveAgentsList = (causeObj.agents || ['metrics', 'log', 'k8s_event', 'history']).filter((agId) => {
      if (agId === 'log' && /0 lỗi|không có lỗi|0 error|0 log error/.test(logSubLower) && !liveTriggeredRules.has('R4') && !liveTriggeredRisks.has('HTTP_5XX_SPIKE')) {
        return false;
      }
      if (agId === 'k8s_event' && /không bất thường|pod ổn định|normal|no anomaly|pod stable/.test(k8sSubLower) && !liveTriggeredRules.has('R5')) {
        return false;
      }
      if (
        agId === 'history' &&
        causeObj.code === 'unknown' &&
        liveWarnMetrics.size === 0 &&
        liveTriggeredRules.size === 0 &&
        liveTriggeredRisks.size === 0 &&
        !hasSimilarHistoryMatch
      ) {
        return false;
      }
      return true;
    });

    return {
      isFlowActive: true,
      isSimulated: false,
      activeCauseObj: causeObj,
      activeActionObj: actionObj,
      secondaryActionObj: secondaryObj,
      activeMetrics: liveWarnMetrics.size > 0 ? liveWarnMetrics : new Set(causeObj.triggerMetrics || []),
      activeRules: liveTriggeredRules.size > 0 ? liveTriggeredRules : new Set(causeObj.triggerRules || []),
      activeRisks: liveTriggeredRisks.size > 0 ? liveTriggeredRisks : new Set(causeObj.triggerRisks || []),
      activeAgents: new Set(liveActiveAgentsList.length > 0 ? liveActiveAgentsList : ['metrics']),
      policyBranch: liveBranch,
      policyReasonVi: resolvedLiveReasonVi,
      liveModeLabel: t('pipeline.branched.liveModeLabel', { cause: causeObj.shortLabelVi, action: actionObj.code }),
    };
  }, [
    t,
    branchedRootCauses,
    branchedActions,
    simulatedCauseCode,
    isAgentConnected,
    liveMetrics,
    ruleEngineChecks,
    riskProbabilities,
    openServiceIncidentsCount,
    isRcaActive,
    isBenignDbCacheState,
    latestIncident,
    latestHitlApproval,
    latestAutoAction,
    latestRecommendation,
    isHitlActive,
    isAutoActionActive,
    isAuditActive,
    isCircuitBreakerTripped,
    pipelineContext?.rcaAgentsSummary?.logSub,
    pipelineContext?.rcaAgentsSummary?.k8sEventSub,
    pipelineContext?.rcaAgentsSummary?.historySub,
  ]);

  const latestLiveStep = actionTimeline.length > 0 ? actionTimeline[actionTimeline.length - 1] : null;
  const isLiveSlaClean = Boolean(
    !isSimulating &&
      isAgentConnected &&
      isPredictionHealthy &&
      !isRiskDetected &&
      (ruleEngineChecks || []).every((r) => !r.triggered) &&
      !Object.values(riskProbabilities || {}).some((r) => Boolean(r?.isTriggered)) &&
      liveCpuVal <= 80 &&
      liveRamVal <= 85 &&
      liveLatVal <= 600 &&
      live5xxVal <= 5 &&
      liveRestartsNum === 0
  );
  const isActionHaltedAudit = Boolean(
    !isSimulating &&
      (isAuditActive || isCircuitBreakerTripped || baseFlow.activeActionObj?.code === 'NO_ACTION')
  );
  // Chỉ bật Vòng lặp 2 (Chưa phục hồi) ở chế độ Live khi dịch vụ thực sự còn vượt ngưỡng SLA VÀ chưa ngắt mạch NO_ACTION
  const isUnrecoveredLoop = Boolean(
    baseFlow.isFlowActive &&
      (verifyOutcomeMode === 'unrecovered' ||
        (verifyOutcomeMode === 'auto' &&
          !isLiveSlaClean &&
          !isActionHaltedAudit &&
          Boolean(latestLiveStep?.isFailedOrUnrecovered)))
  );
  const isCalmAuditCooldown = Boolean(
    !isSimulating &&
      baseFlow.isFlowActive &&
      isLiveSlaClean &&
      isActionHaltedAudit &&
      baseFlow.activeCauseObj?.code === 'unknown' &&
      !isHitlActive &&
      !isAutoActionActive &&
      !isVerifyingInProgress
  );

  const escalatedActionObj = isUnrecoveredLoop
    ? baseFlow.secondaryActionObj || branchedActions[9]
    : null;
  const effectiveDisplayActionObj = isUnrecoveredLoop ? escalatedActionObj : baseFlow.activeActionObj;
  const effectivePolicyBranch = isUnrecoveredLoop
    ? escalatedActionObj?.defaultBranch || 'AUDIT'
    : baseFlow.policyBranch;

  const flowState = {
    ...baseFlow,
    isUnrecoveredLoop,
    isCalmAuditCooldown,
    escalatedActionObj,
    effectiveDisplayActionObj,
    effectivePolicyBranch,
  };

  // ==========================================
  // 2. BỐ CỤC TOÀN LUỒNG CÓ 00 SERVICE ĐẦU TIÊN (4090PX) + RULE HÀNG NGANG
  // ==========================================
  // Rule Engine xếp thành 1 hàng ngang 6 thẻ phía trên 02 AI Hub & 03 7 Đầu Rủi Ro
  const RULE_ROW_X = 695;
  const RULE_CARD_W = 148;
  const RULE_CARD_GAP = 10; // 6 * 148 + 5 * 10 = 938px (695 .. 1633)
  const RULE_ROW_TOTAL_W = 6 * RULE_CARD_W + 5 * RULE_CARD_GAP;
  const RULE_ROW_H = 66;
  const RULE_ROW_Y = topOffset + 150;
  const RULE_COMPACT_X = 814;
  const RULE_COMPACT_W = 700;
  const RULE_COMPACT_H = 56;
  const RULE_COMPACT_Y = topOffset + 154;

  const HUB_X = 760;
  const HUB_W = 420;
  const HUB_H = 430;
  const HUB_Y = topOffset + 376;

  const R_X = 1290;
  const R_W = 276;
  const R_H = 54;
  const R_GAP = 11;
  const R_TOTAL_H = Math.max(riskNodes.length, 1) * R_H + Math.max(riskNodes.length - 1, 0) * R_GAP; // 444px
  const R_START_Y = HUB_Y + HUB_H / 2 - R_TOTAL_H / 2;
  const R_COMPACT_H = 212;
  const R_COMPACT_Y = HUB_Y + HUB_H / 2 - R_COMPACT_H / 2;

  // Trục giữa chung cho các cột chính (00, 01, 02, 03, 04A..07)
  const D2_MID_Y = Math.round(HUB_Y + HUB_H / 2);

  // 00: Target Service / Workload (nối ra 3 luồng thu thập: Metrics -> 01, Logs -> Log Agent, K8s Events -> K8s Event Agent)
  const SV_X = 20;
  const SV_W = 236;
  const SV_H = 266;
  const SV_Y = Math.round(D2_MID_Y - SV_H / 2);

  // 01: Viễn trắc (8 Metric Inputs xếp dọc)
  const M_X = 350;
  const M_W = 224;
  const M_H = 52;
  const M_GAP = 9;
  const M_TOTAL_H = Math.max(metricConfigs.length, 1) * M_H + Math.max(metricConfigs.length - 1, 0) * M_GAP; // 479px
  const M_START_Y = Math.round(D2_MID_Y - M_TOTAL_H / 2);
  const M_COMPACT_H = 212;
  const M_COMPACT_Y = Math.round(D2_MID_Y - M_COMPACT_H / 2);

  // 04A: 4 Agent Độc Lập xếp dọc (chừa 319px sau Cột 03 cho làn Rule + 2 luồng Log/Event từ 00 Service)
  const AG_X = 1885;
  const AG_W = 262;
  const AG_H = 114;
  const AG_GAP = 22;
  const AG_TOTAL_H = 4 * AG_H + 3 * AG_GAP; // 522px
  const AG_START_Y = Math.round(D2_MID_Y - AG_TOTAL_H / 2);

  // 04B: RootCauseAgent (16 Nguyên nhân gốc xếp dọc)
  const RC_X = 2245;
  const RC_W = 356;
  const RC_ITEM_H = 42;
  const RC_ITEM_GAP = 9;
  const RC_TOTAL_H = branchedRootCauses.length * RC_ITEM_H + (branchedRootCauses.length - 1) * RC_ITEM_GAP; // 807px
  const RC_START_Y = Math.round(D2_MID_Y - RC_TOTAL_H / 2);
  const RC_COMPACT_H = 300;
  const RC_COMPACT_Y = Math.round(D2_MID_Y - RC_COMPACT_H / 2);

  // 05: RecommendationAgent & Policy Engine
  const PL_X = 2695;
  const PL_W = 260;
  const PL_H = 320;
  const PL_Y = Math.round(D2_MID_Y - PL_H / 2);

  // 06A: 10 Action xếp dọc
  const AC_X = 3050;
  const AC_W = 340;
  const AC_ITEM_H = 54;
  const AC_ITEM_GAP = 12;
  const AC_TOTAL_H = branchedActions.length * AC_ITEM_H + (branchedActions.length - 1) * AC_ITEM_GAP; // 648px
  const AC_START_Y = Math.round(D2_MID_Y - AC_TOTAL_H / 2);
  const AC_COMPACT_H = 300;
  const AC_COMPACT_Y = Math.round(D2_MID_Y - AC_COMPACT_H / 2);

  // 06B: Cổng Điều Phối K8s
  const GT_X = 3480;
  const GT_W = 234;
  const GT_H = 132;
  const GT_GAP = 24;
  const GT_TOTAL_H = 3 * GT_H + 2 * GT_GAP; // 444px
  const GT_START_Y = Math.round(D2_MID_Y - GT_TOTAL_H / 2);

  // 07: Hậu Kiểm 60s
  const VF_X = 3805;
  const VF_W = 260;
  const VF_H = 386;
  const VF_Y = Math.round(D2_MID_Y - VF_H / 2);

  // Rãnh đáy 2 đường thu thập LogsCollector / EventsCollector (nằm dưới 01/02/03/04A, phía trên 2 vòng lặp đáy)
  const LOG_COLLECT_BUS_Y = AG_START_Y + AG_TOTAL_H + 34;
  const EVENT_COLLECT_BUS_Y = AG_START_Y + AG_TOTAL_H + 58;

  // Kênh vòng lặp đáy
  const LOWEST_D2_Y = Math.max(R_START_Y + R_TOTAL_H, RC_START_Y + RC_TOTAL_H, EVENT_COLLECT_BUS_Y + 18);
  const FEEDBACK_RESOLVE_Y = LOWEST_D2_Y + 46;
  const FEEDBACK_ESCALATE_Y = LOWEST_D2_Y + 84;

  // ==========================================
  // 3. HELPER TÍN HIỆU METRIC / RULE / RISK
  // ==========================================
  const effectiveMetricState = (cfg) => {
    const live = liveMetrics[cfg.key] || { latest: '0.00', avg: '0.00', isWarning: false };
    const isSimTriggered = isSimulating && flowState.activeMetrics.has(cfg.key);
    const isWarn = isSimulating ? isSimTriggered : live.isWarning;
    return { ...live, isWarning: isWarn, isSimTriggered };
  };

  const effectiveRuleChecks = ruleEngineChecks.map((rule) => {
    const isTriggered = isSimulating ? flowState.activeRules.has(rule.id) : rule.triggered;
    return { ...rule, effectiveTriggered: isTriggered };
  });
  const effectiveRuleTriggerCount = effectiveRuleChecks.filter((r) => r.effectiveTriggered).length;
  const isRuleActiveAny = effectiveRuleTriggerCount > 0;

  const effectiveRiskItems = riskNodes.map((node) => {
    const baseInfo = riskProbabilities[node.riskKey] || {
      prob: 0,
      isTriggered: false,
      thresholdPercent: Math.round(node.threshold * 100),
      probPercent: '0%',
    };
    const isTriggered = isSimulating ? flowState.activeRisks.has(node.riskKey) : baseInfo.isTriggered;
    const displayPercent = isSimulating && isTriggered ? `${Math.max(baseInfo.thresholdPercent + 8, 85)}%` : baseInfo.probPercent;
    return { ...node, ...baseInfo, effectiveTriggered: isTriggered, displayPercent };
  });
  const triggeredRiskItemsCount = effectiveRiskItems.filter((r) => r.effectiveTriggered).length;
  const warningMetricItemsCount = metricConfigs.filter((c) => effectiveMetricState(c).isWarning).length;

  // ==========================================
  // 4. TÍNH ĐƯỜNG DÂY SVG NỐI THẲNG MỖI THẺ → ĐÚNG THẺ ĐÍCH
  // ==========================================
  // 4.1: 01 Viễn trắc → 02 AI Hub
  const edgesMetricsToHub = isTelemetryExpanded
    ? metricConfigs.map((cfg, idx) => {
        const sy = M_START_Y + idx * (M_H + M_GAP) + M_H / 2;
        const sx = M_X + M_W;
        const ey = Math.round(HUB_Y + 42 + idx * ((HUB_H - 84) / Math.max(metricConfigs.length - 1, 1)));
        const mx = sx + (HUB_X - sx) * 0.5;
        const mState = effectiveMetricState(cfg);
        const isFocused = selectedMetricKey === cfg.key;
        const isDimmed = Boolean(selectedMetricKey) && !isFocused;
        return {
          id: `d2-m-${cfg.key}`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${HUB_X} ${ey}`,
          active: mState.isWarning || isFocused,
          animating: (isAgentConnected || isSimulating) && !isDimmed,
          idleOpacity: isDimmed ? 0.28 : undefined,
          color: mState.isWarning ? '#EF4444' : cfg.color,
        };
      })
    : [
        {
          id: 'd2-m-compact',
          pathD: `M ${M_X + M_W} ${D2_MID_Y} C ${M_X + M_W + 35} ${D2_MID_Y}, ${HUB_X - 35} ${HUB_Y + HUB_H / 2}, ${HUB_X} ${HUB_Y + HUB_H / 2}`,
          active: warningMetricItemsCount > 0 || Boolean(selectedMetricKey),
          animating: isAgentConnected || isSimulating,
          color: warningMetricItemsCount > 0 ? '#F59E0B' : '#10B981',
        },
      ];

  // Helper vẽ đường thẳng gãy khúc bo góc tròn (PCB parallel lanes, mỗi dây 1 làn riêng)
  const buildRoundedPolyline = (pts, radius = 10) => {
    if (!pts || pts.length < 2) return '';
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [px, py] = pts[i - 1];
      const [cx, cy] = pts[i];
      const [nx, ny] = pts[i + 1];
      const dx1 = cx - px;
      const dy1 = cy - py;
      const dx2 = nx - cx;
      const dy2 = ny - cy;
      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      if (len1 < 0.5 || len2 < 0.5) {
        d += ` L ${cx} ${cy}`;
        continue;
      }
      const r = Math.min(radius, len1 / 2, len2 / 2);
      const bx = cx - (dx1 / len1) * r;
      const by = cy - (dy1 / len1) * r;
      const ax = cx + (dx2 / len2) * r;
      const ay = cy + (dy2 / len2) * r;
      d += ` L ${bx.toFixed(1)} ${by.toFixed(1)} Q ${cx} ${cy}, ${ax.toFixed(1)} ${ay.toFixed(1)}`;
    }
    const last = pts[pts.length - 1];
    d += ` L ${last[0]} ${last[1]}`;
    return d;
  };

  // 4.0A: 00 Target Service → 01 Viễn trắc (Luồng thu thập Metrics Server / Prometheus / Probe)
  const edgesServiceToTelemetry = isTelemetryExpanded
    ? metricConfigs.map((cfg, idx) => {
        const sx = SV_X + SV_W;
        const sy = SV_Y + 46 + idx * 14;
        const ey = M_START_Y + idx * (M_H + M_GAP) + M_H / 2;
        const mx = sx + (M_X - sx) * 0.5;
        const mState = effectiveMetricState(cfg);
        return {
          id: `d2-sv-to-m-${cfg.key}`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${M_X} ${ey}`,
          active: mState.isWarning,
          animating: isAgentConnected || isSimulating,
          color: mState.isWarning ? '#EF4444' : cfg.color,
        };
      })
    : [
        {
          id: 'd2-sv-to-m-compact',
          pathD: buildRoundedPolyline(
            [
              [SV_X + SV_W, SV_Y + 96],
              [Math.round(SV_X + SV_W + (M_X - (SV_X + SV_W)) * 0.5), SV_Y + 96],
              [Math.round(SV_X + SV_W + (M_X - (SV_X + SV_W)) * 0.5), D2_MID_Y],
              [M_X, D2_MID_Y],
            ],
            12
          ),
          active: warningMetricItemsCount > 0 || (flowState.isFlowActive && !isCalmAuditCooldown),
          animating: isAgentConnected || isSimulating,
          color: warningMetricItemsCount > 0 ? '#F59E0B' : '#10B981',
        },
      ];

  // 4.0B: Cách A — 00 Target Service → Log Agent & K8s Event Agent (tách rãnh đáy không vắt ngang 02 & 03)
  const isLogCollectorActive = Boolean(flowState.isFlowActive && flowState.activeAgents.has('log'));
  const isK8sCollectorActive = Boolean(flowState.isFlowActive && flowState.activeAgents.has('k8s_event'));
  const svLogOutY = SV_Y + 206;
  const svEvOutY = SV_Y + 238;
  const logDropX = SV_X + SV_W + 46;
  const evDropX = SV_X + SV_W + 24;
  const logRiseX = AG_X - 48;
  const evRiseX = AG_X - 28;
  const agLogEntryY = AG_START_Y + 1 * (AG_H + AG_GAP) + 84;
  const agEvEntryY = AG_START_Y + 2 * (AG_H + AG_GAP) + 84;

  const edgesServiceToAgents = [
    {
      id: 'd2-sv-to-log-agent',
      pathD: buildRoundedPolyline(
        [
          [SV_X + SV_W, svLogOutY],
          [logDropX, svLogOutY],
          [logDropX, LOG_COLLECT_BUS_Y],
          [logRiseX, LOG_COLLECT_BUS_Y],
          [logRiseX, agLogEntryY],
          [AG_X, agLogEntryY],
        ],
        12
      ),
      active: isLogCollectorActive,
      animating: isAgentConnected || isSimulating,
      color: isLogCollectorActive ? '#D97706' : '#F59E0B',
      hasCollectorArrow: isLogCollectorActive,
    },
    {
      id: 'd2-sv-to-k8s-agent',
      pathD: buildRoundedPolyline(
        [
          [SV_X + SV_W, svEvOutY],
          [evDropX, svEvOutY],
          [evDropX, EVENT_COLLECT_BUS_Y],
          [evRiseX, EVENT_COLLECT_BUS_Y],
          [evRiseX, agEvEntryY],
          [AG_X, agEvEntryY],
        ],
        12
      ),
      active: isK8sCollectorActive,
      animating: isAgentConnected || isSimulating,
      color: isK8sCollectorActive ? '#059669' : '#10B981',
      hasCollectorArrow: isK8sCollectorActive,
    },
  ];

  // 4.2: 01 Viễn trắc → Rule Engine Hàng Ngang (đường thẳng bo góc tròn, mỗi dây tách 1 làn riêng biệt)
  const edgesMetricsToRules = [];
  if (isRuleExpanded) {
    let metricRuleLaneIdx = 0;
    effectiveRuleChecks.forEach((rule) => {
      const rIdx = effectiveRuleChecks.indexOf(rule);
      const ruleLeft = RULE_ROW_X + rIdx * (RULE_CARD_W + RULE_CARD_GAP);
      const ryIn = RULE_ROW_Y + RULE_ROW_H;
      const spec = RULE_AGENT_MAP[rule.id] || { sourceMetrics: [] };
      const isRuleTrig = rule.effectiveTriggered;

      if (isTelemetryExpanded) {
        const srcList = spec.sourceMetrics || [];
        srcList.forEach((mKey, sIdx) => {
          const mIdx = metricConfigs.findIndex((m) => m.key === mKey);
          if (mIdx < 0) return;
          const lane = metricRuleLaneIdx++;
          const mY = M_START_Y + mIdx * (M_H + M_GAP) + M_H / 2;
          const mState = effectiveMetricState(metricConfigs[mIdx]);
          const activeLink = Boolean(isRuleTrig || mState.isWarning);
          const sx = M_X + M_W;
          const rxIn = Math.round(ruleLeft + RULE_CARD_W * 0.5 + (sIdx - (srcList.length - 1) / 2) * 32);
          const busX = M_X + M_W + 24 + lane * 12;
          const busY = ryIn + 18 + lane * 10;
          edgesMetricsToRules.push({
            id: `d2-m-${mKey}-to-${rule.id}`,
            pathD: buildRoundedPolyline(
              [
                [sx, mY],
                [busX, mY],
                [busX, busY],
                [rxIn, busY],
                [rxIn, ryIn],
              ],
              10
            ),
            active: activeLink,
            color: activeLink ? '#EA580C' : '#CBD5E1',
          });
        });
      } else {
        const lane = metricRuleLaneIdx++;
        const sx = M_X + M_W;
        const rxIn = Math.round(ruleLeft + RULE_CARD_W * 0.5);
        const busX = M_X + M_W + 32 + lane * 14;
        const busY = ryIn + 20 + lane * 12;
        edgesMetricsToRules.push({
          id: `d2-compact-to-${rule.id}`,
          pathD: buildRoundedPolyline(
            [
              [sx, D2_MID_Y],
              [busX, D2_MID_Y],
              [busX, busY],
              [rxIn, busY],
              [rxIn, ryIn],
            ],
            11
          ),
          active: isRuleTrig,
          color: isRuleTrig ? '#EA580C' : '#CBD5E1',
        });
      }
    });
  } else {
    const targetY = RULE_COMPACT_Y + RULE_COMPACT_H / 2;
    const sx = M_X + M_W;
    if (isTelemetryExpanded) {
      metricConfigs.forEach((cfg, mIdx) => {
        const mY = M_START_Y + mIdx * (M_H + M_GAP) + M_H / 2;
        const mState = effectiveMetricState(cfg);
        const busX = M_X + M_W + 30 + mIdx * 12;
        const yIn = targetY + (mIdx - (metricConfigs.length - 1) / 2) * 4;
        edgesMetricsToRules.push({
          id: `d2-m-${cfg.key}-to-rule-compact`,
          pathD: buildRoundedPolyline(
            [
              [sx, mY],
              [busX, mY],
              [busX, yIn],
              [RULE_COMPACT_X, yIn],
            ],
            10
          ),
          active: Boolean(mState.isWarning && isRuleActiveAny),
          color: mState.isWarning && isRuleActiveAny ? '#EA580C' : '#CBD5E1',
        });
      });
    } else {
      const busX = Math.round((sx + RULE_COMPACT_X) / 2);
      edgesMetricsToRules.push({
        id: 'd2-m-to-rule-compact',
        pathD: buildRoundedPolyline(
          [
            [sx, D2_MID_Y],
            [busX, D2_MID_Y],
            [busX, targetY],
            [RULE_COMPACT_X, targetY],
          ],
          14
        ),
        active: isRuleActiveAny,
        animating: isAgentConnected || isSimulating,
        color: isRuleActiveAny ? '#EA580C' : '#F59E0B',
      });
    }
  }

  // 4.3: 02 AI Hub → 03 7 Đầu Rủi Ro
  const hubOutPort = { x: HUB_X + HUB_W, y: HUB_Y + HUB_H / 2 };
  const edgesHubToRisks = isRisksExpanded
    ? effectiveRiskItems.map((node, idx) => {
        const ey = R_START_Y + idx * (R_H + R_GAP) + R_H / 2;
        const mx = hubOutPort.x + (R_X - hubOutPort.x) * 0.5;
        const isOpt = node.riskKey === 'SCALE_DOWN_CANDIDATE';
        return {
          id: `d2-r-${node.id}`,
          pathD: `M ${hubOutPort.x} ${hubOutPort.y} C ${mx} ${hubOutPort.y}, ${mx} ${ey}, ${R_X} ${ey}`,
          active: node.effectiveTriggered,
          color: node.effectiveTriggered ? (isOpt ? '#0284C7' : '#EF4444') : '#CBD5E1',
        };
      })
    : [
        {
          id: 'd2-r-compact',
          pathD: `M ${hubOutPort.x} ${hubOutPort.y} L ${R_X} ${R_COMPACT_Y + R_COMPACT_H / 2}`,
          active: triggeredRiskItemsCount > 0,
          color: triggeredRiskItemsCount > 0 ? '#EF4444' : '#CBD5E1',
        },
      ];

  // 4.4: Rule Engine Hàng Ngang (R1..R6) → ĐÚNG các Agent liên quan (mỗi dây 1 làn bo góc tách riêng, không chập đường)
  const edgesRulesToAgents = [];
  if (isRuleExpanded) {
    let ruleAgentRank = 0;
    effectiveRuleChecks.forEach((rule, rIdx) => {
      const ruleLeft = RULE_ROW_X + rIdx * (RULE_CARD_W + RULE_CARD_GAP);
      const ryOut = RULE_ROW_Y;
      const spec = RULE_AGENT_MAP[rule.id] || { agents: ['metrics', 'k8s_event'] };
      const isTrig = rule.effectiveTriggered;
      const sortedTargets = [...(spec.agents || [])]
        .map((agId) => ({
          agId,
          agIdx: branchedContextAgents.findIndex((a) => a.id === agId),
        }))
        .filter((item) => item.agIdx >= 0)
        .sort((a, b) => a.agIdx - b.agIdx);

      sortedTargets.forEach(({ agId, agIdx }, sIdx) => {
        const rank = ruleAgentRank++;
        const agY = Math.round(AG_START_Y + agIdx * (AG_H + AG_GAP) + AG_H / 2 + (rIdx - 2.5) * 3);
        const rxOut = Math.round(ruleLeft + RULE_CARD_W * 0.5 + (sIdx - (sortedTargets.length - 1) / 2) * 26);
        const laneY = Math.round(topOffset + 48 + rank * 5.8);
        const dropX = Math.round(AG_X - 75 - rank * 9.5);
        edgesRulesToAgents.push({
          id: `d2-rule-${rule.id}-ag-${agId}`,
          pathD: buildRoundedPolyline(
            [
              [rxOut, ryOut],
              [rxOut, laneY],
              [dropX, laneY],
              [dropX, agY],
              [AG_X, agY],
            ],
            10
          ),
          active: isTrig,
          color: isTrig ? '#EA580C' : '#CBD5E1',
          hasArrow: isTrig,
        });
      });
    });
  } else {
    const activeRuleTargets = new Set(
      effectiveRuleChecks
        .filter((r) => r.effectiveTriggered)
        .flatMap((r) => RULE_AGENT_MAP[r.id]?.agents || [])
    );
    const sx = RULE_COMPACT_X + RULE_COMPACT_W;
    const sy = RULE_COMPACT_Y + RULE_COMPACT_H / 2;
    branchedContextAgents.forEach((ag, agIdx) => {
      const agY = AG_START_Y + agIdx * (AG_H + AG_GAP) + AG_H / 2;
      const isRuleTarget = activeRuleTargets.has(ag.id);
      const exitY = Math.round(sy + (agIdx - 1.5) * 9);
      const dropX = AG_X - 75 - agIdx * 20;
      edgesRulesToAgents.push({
        id: `d2-rule-compact-ag-${ag.id}`,
        pathD: buildRoundedPolyline(
          [
            [sx, exitY],
            [dropX, exitY],
            [dropX, agY],
            [AG_X, agY],
          ],
          12
        ),
        active: isRuleTarget,
        color: isRuleTarget ? '#EA580C' : '#CBD5E1',
        hasArrow: isRuleTarget,
      });
    });
  }

  // 4.5: Cột 03 (7 Đầu Rủi Ro) → ĐÚNG các Agent liên quan (theo RISK_AGENT_MAP)
  const edgesSignalsToAgents = [];
  if (isRisksExpanded) {
    effectiveRiskItems.forEach((node, rIdx) => {
      const sy = R_START_Y + rIdx * (R_H + R_GAP) + R_H / 2;
      const sx = R_X + R_W;
      const targetAgIds = RISK_AGENT_MAP[node.riskKey] || ['metrics', 'k8s_event'];
      targetAgIds.forEach((agId) => {
        const agIdx = branchedContextAgents.findIndex((a) => a.id === agId);
        if (agIdx < 0) return;
        const ag = branchedContextAgents[agIdx];
        const agY = AG_START_Y + agIdx * (AG_H + AG_GAP) + AG_H / 2;
        const isAgActive = flowState.isFlowActive && flowState.activeAgents.has(ag.id);
        const mx = sx + (AG_X - sx) * 0.52;
        edgesSignalsToAgents.push({
          id: `d2-sig-${node.id}-ag-${ag.id}`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${agY}, ${AG_X} ${agY}`,
          active: Boolean(node.effectiveTriggered && isAgActive),
          suppressAnimation: isCalmAuditCooldown,
          color: node.effectiveTriggered && isAgActive ? ag.color : '#CBD5E1',
        });
      });
    });
  } else {
    branchedContextAgents.forEach((ag, agIdx) => {
      const agY = AG_START_Y + agIdx * (AG_H + AG_GAP) + AG_H / 2;
      const isAgActive = flowState.isFlowActive && flowState.activeAgents.has(ag.id);
      const sx = R_X + R_W;
      const sy = R_COMPACT_Y + R_COMPACT_H / 2;
      const mx = sx + (AG_X - sx) * 0.5;
      edgesSignalsToAgents.push({
        id: `d2-sig-compact-ag-${ag.id}`,
        pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${agY}, ${AG_X} ${agY}`,
        active: Boolean(isAgActive && (triggeredRiskItemsCount > 0 || flowState.isFlowActive)),
        suppressAnimation: isCalmAuditCooldown,
        color: ag.color,
      });
    });
  }

  // 4.6: 04A 4 Agent → 04B 16 Nguyên Nhân Gốc
  const targetCauseIndex = flowState.activeCauseObj
    ? branchedRootCauses.findIndex((c) => c.code === flowState.activeCauseObj.code)
    : -1;

  const edgesAgentsToCauses = [];
  if (isCausesExpanded) {
    branchedContextAgents.forEach((ag, agIdx) => {
      const sy = AG_START_Y + agIdx * (AG_H + AG_GAP) + AG_H / 2;
      const sx = AG_X + AG_W;
      const mx = sx + (RC_X - sx) * 0.5;
      const isAgActive = flowState.isFlowActive && flowState.activeAgents.has(ag.id);

      branchedRootCauses.forEach((cause, cIdx) => {
        const causeAgents = Array.isArray(cause.agents) ? cause.agents : [];
        if (!causeAgents.includes(ag.id)) return;

        const isActiveEdge = cIdx === targetCauseIndex && isAgActive;
        const ey = RC_START_Y + cIdx * (RC_ITEM_H + RC_ITEM_GAP) + RC_ITEM_H / 2;
        edgesAgentsToCauses.push({
          id: `d2-ag-${ag.id}-to-${cause.code}`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${RC_X} ${ey}`,
          active: isActiveEdge,
          suppressAnimation: isCalmAuditCooldown,
          color: isActiveEdge ? ag.color : '#CBD5E1',
          idleOpacity: flowState.isFlowActive ? 0.22 : 0.36,
        });
      });
    });
  } else {
    branchedContextAgents.forEach((ag, agIdx) => {
      const sy = AG_START_Y + agIdx * (AG_H + AG_GAP) + AG_H / 2;
      const sx = AG_X + AG_W;
      const ey = RC_COMPACT_Y + 52 + agIdx * 62;
      const mx = sx + (RC_X - sx) * 0.5;
      const isAgActive = flowState.isFlowActive && flowState.activeAgents.has(ag.id);
      edgesAgentsToCauses.push({
        id: `d2-ag-${ag.id}-compact`,
        pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${RC_X} ${ey}`,
        active: isAgActive,
        suppressAnimation: isCalmAuditCooldown,
        color: ag.color,
      });
    });
  }

  // 4.7: 04B 16 Nguyên Nhân → 05 Policy
  const edgesCausesToPolicy = isCausesExpanded
    ? branchedRootCauses.map((cause, idx) => {
        const sy = RC_START_Y + idx * (RC_ITEM_H + RC_ITEM_GAP) + RC_ITEM_H / 2;
        const sx = RC_X + RC_W;
        const isTarget = flowState.isFlowActive && flowState.activeCauseObj?.code === cause.code;
        const mx = sx + (PL_X - sx) * 0.5;
        return {
          id: `d2-cause-${cause.code}-policy`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${D2_MID_Y}, ${PL_X} ${D2_MID_Y}`,
          active: isTarget,
          suppressAnimation: isCalmAuditCooldown,
          color: isTarget ? cause.color : '#CBD5E1',
        };
      })
    : [
        {
          id: 'd2-cause-compact-policy',
          pathD: `M ${RC_X + RC_W} ${D2_MID_Y} L ${PL_X} ${D2_MID_Y}`,
          active: flowState.isFlowActive,
          suppressAnimation: isCalmAuditCooldown,
          color: flowState.activeCauseObj?.color || '#7C3AED',
        },
      ];

  // 4.8: 05 Policy → 06A 10 Action
  const edgesPolicyToActions = isActionsExpanded
    ? branchedActions.map((act, idx) => {
        const ey = AC_START_Y + idx * (AC_ITEM_H + AC_ITEM_GAP) + AC_ITEM_H / 2;
        const sx = PL_X + PL_W;
        const isCurrentTarget = flowState.isFlowActive && flowState.effectiveDisplayActionObj?.code === act.code;
        const isInitialAttempted =
          flowState.isFlowActive &&
          flowState.isUnrecoveredLoop &&
          flowState.activeActionObj?.code === act.code &&
          flowState.effectiveDisplayActionObj?.code !== act.code;
        const mx = sx + (AC_X - sx) * 0.5;
        return {
          id: `d2-policy-act-${act.code}`,
          pathD: `M ${sx} ${D2_MID_Y} C ${mx} ${D2_MID_Y}, ${mx} ${ey}, ${AC_X} ${ey}`,
          active: isCurrentTarget,
          suppressAnimation: isCalmAuditCooldown,
          secondary: isInitialAttempted,
          color: isCurrentTarget ? (flowState.isUnrecoveredLoop ? '#EA580C' : act.color) : isInitialAttempted ? '#94A3B8' : '#CBD5E1',
        };
      })
    : [
        {
          id: 'd2-policy-act-compact',
          pathD: `M ${PL_X + PL_W} ${D2_MID_Y} L ${AC_X} ${D2_MID_Y}`,
          active: flowState.isFlowActive,
          suppressAnimation: isCalmAuditCooldown,
          color: flowState.isUnrecoveredLoop ? '#EA580C' : flowState.effectiveDisplayActionObj?.color || '#D97706',
        },
      ];

  // 4.9: 06A 10 Action → 06B 3 Cổng → 07 Hậu Kiểm 60s
  const policyGateCards = [
    { ...policyBranchMeta.AUTO, y: GT_START_Y },
    { ...policyBranchMeta.HITL, y: GT_START_Y + GT_H + GT_GAP },
    { ...policyBranchMeta.AUDIT, y: GT_START_Y + 2 * (GT_H + GT_GAP) },
  ];
  const gateByCode = Object.fromEntries(policyGateCards.map((gate) => [gate.code, gate]));
  const activeActIdx = flowState.effectiveDisplayActionObj
    ? branchedActions.findIndex((a) => a.code === flowState.effectiveDisplayActionObj.code)
    : -1;

  const edgesActionsToGates = isActionsExpanded
    ? branchedActions.map((act, actIdx) => {
        const isCurrentAction = flowState.isFlowActive && actIdx === activeActIdx;
        const defaultBranch = gateByCode[act.defaultBranch] ? act.defaultBranch : 'AUDIT';
        const resolvedBranch =
          isCurrentAction && gateByCode[flowState.effectivePolicyBranch]
            ? flowState.effectivePolicyBranch
            : defaultBranch;
        const targetGate = gateByCode[resolvedBranch];
        const sx = AC_X + AC_W;
        const sy = AC_START_Y + actIdx * (AC_ITEM_H + AC_ITEM_GAP) + AC_ITEM_H / 2;
        const ey = targetGate.y + GT_H / 2;
        const mx = sx + (GT_X - sx) * 0.5;
        return {
          id: `d2-act-${act.code}-to-${resolvedBranch}`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${GT_X} ${ey}`,
          active: isCurrentAction,
          suppressAnimation: isCalmAuditCooldown,
          color: targetGate.color,
          idleOpacity: flowState.isFlowActive ? 0.3 : 0.62,
        };
      })
    : policyGateCards.map((gate) => {
        const isActiveGate = flowState.isFlowActive && flowState.effectivePolicyBranch === gate.code;
        const sx = AC_X + AC_W;
        const sy = D2_MID_Y;
        const ey = gate.y + GT_H / 2;
        const mx = sx + (GT_X - sx) * 0.5;
        return {
          id: `d2-act-gate-${gate.code}`,
          pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${GT_X} ${ey}`,
          active: isActiveGate,
          suppressAnimation: isCalmAuditCooldown,
          color: gate.color,
        };
      });

  if (
    isActionsExpanded &&
    flowState.isFlowActive &&
    activeActIdx < 0 &&
    gateByCode[flowState.effectivePolicyBranch]
  ) {
    const fallbackGate = gateByCode[flowState.effectivePolicyBranch];
    const sx = AC_X + AC_W;
    const sy = D2_MID_Y;
    const ey = fallbackGate.y + GT_H / 2;
    const mx = sx + (GT_X - sx) * 0.5;
    edgesActionsToGates.push({
      id: `d2-act-fallback-to-${fallbackGate.code}`,
      pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${GT_X} ${ey}`,
      active: true,
      color: fallbackGate.color,
    });
  }

  const edgesGatesToVerify = policyGateCards
    .filter((gate) => gate.code !== 'AUDIT')
    .map((gate) => {
      const isActiveGate = flowState.isFlowActive && flowState.effectivePolicyBranch === gate.code;
      const sx = GT_X + GT_W;
      const sy = gate.y + GT_H / 2;
      const ey = D2_MID_Y;
      const mx = sx + (VF_X - sx) * 0.5;
      return {
        id: `d2-gate-verify-${gate.code}`,
        pathD: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${VF_X} ${ey}`,
        active: isActiveGate,
        color: gate.color,
      };
    });

  // 4.10: HAI ĐƯỜNG VÒNG LẶP KHÉP KÍN TỪ 07 HẬU KIỂM 60S
  const verifyBottomResolveX = VF_X + VF_W * 0.34;
  const verifyBottomEscalateX = VF_X + VF_W * 0.68;
  const verifyBottomY = VF_Y + VF_H;
  const serviceBottomX = SV_X + SV_W / 2;
  const serviceBottomY = SV_Y + SV_H;
  const rcaBottomX = RC_X + RC_W / 2;
  const rcaBottomY = isCausesExpanded ? RC_START_Y + RC_TOTAL_H : RC_COMPACT_Y + RC_COMPACT_H;

  const d2FeedbackResolvePath = `M ${verifyBottomResolveX} ${verifyBottomY} L ${verifyBottomResolveX} ${FEEDBACK_RESOLVE_Y - 16} Q ${verifyBottomResolveX} ${FEEDBACK_RESOLVE_Y} ${verifyBottomResolveX - 16} ${FEEDBACK_RESOLVE_Y} L ${serviceBottomX + 16} ${FEEDBACK_RESOLVE_Y} Q ${serviceBottomX} ${FEEDBACK_RESOLVE_Y} ${serviceBottomX} ${FEEDBACK_RESOLVE_Y - 16} L ${serviceBottomX} ${serviceBottomY + 8}`;
  const d2FeedbackEscalatePath = `M ${verifyBottomEscalateX} ${verifyBottomY} L ${verifyBottomEscalateX} ${FEEDBACK_ESCALATE_Y - 16} Q ${verifyBottomEscalateX} ${FEEDBACK_ESCALATE_Y} ${verifyBottomEscalateX - 16} ${FEEDBACK_ESCALATE_Y} L ${rcaBottomX + 16} ${FEEDBACK_ESCALATE_Y} Q ${rcaBottomX} ${FEEDBACK_ESCALATE_Y} ${rcaBottomX} ${FEEDBACK_ESCALATE_Y - 16} L ${rcaBottomX} ${rcaBottomY + 8}`;

  const causeTriggers = flowState.activeMetrics;
  const verificationChecks = isSimulating
    ? [
        {
          label: t('pipeline.branched.verifyChecks.cpuRam'),
          ok: !(flowState.isUnrecoveredLoop && (causeTriggers.has('cpu') || causeTriggers.has('ram'))),
          failText: t('pipeline.branched.verifyChecks.exceeded'),
          okText: t('pipeline.branched.verifyChecks.safe'),
        },
        {
          label: t('pipeline.branched.verifyChecks.latency'),
          ok: !(flowState.isUnrecoveredLoop && (causeTriggers.has('latency') || causeTriggers.has('request_rate') || causeTriggers.size === 0)),
          failText: t('pipeline.branched.verifyChecks.latFail'),
          okText: t('pipeline.branched.verifyChecks.latOk'),
        },
        {
          label: t('pipeline.branched.verifyChecks.http5xx'),
          ok: !(flowState.isUnrecoveredLoop && causeTriggers.has('http_5xx_rate')),
          failText: t('pipeline.branched.verifyChecks.still5xx'),
          okText: t('pipeline.branched.verifyChecks.zero5xx'),
        },
        {
          label: t('pipeline.branched.verifyChecks.podRestart'),
          ok: !(flowState.isUnrecoveredLoop && (causeTriggers.has('pod_restart_count') || causeTriggers.has('replica_count') || causeTriggers.has('disk'))),
          failText: t('pipeline.branched.verifyChecks.unstable'),
          okText: 'Ready (Δ=0)',
        },
      ]
    : [
        {
          label: t('pipeline.branched.verifyChecks.cpuRam'),
          ok: verifyOutcomeMode !== 'unrecovered' && liveCpuVal <= 80 && liveRamVal <= 85,
          failText: `${liveCpuVal.toFixed(0)}% / ${liveRamVal.toFixed(0)}%`,
          okText: `${liveCpuVal.toFixed(0)}% / ${liveRamVal.toFixed(0)}% ✓`,
        },
        {
          label: t('pipeline.branched.verifyChecks.latency'),
          ok: verifyOutcomeMode !== 'unrecovered' && liveLatVal <= 600,
          failText: `${liveLatVal.toFixed(0)}ms (>600)`,
          okText: `${liveLatVal.toFixed(0)}ms ✓`,
        },
        {
          label: t('pipeline.branched.verifyChecks.http5xx'),
          ok: verifyOutcomeMode !== 'unrecovered' && live5xxVal <= 5,
          failText: `${live5xxVal.toFixed(1)}% (>5%)`,
          okText: `${live5xxVal.toFixed(1)}% ✓`,
        },
        {
          label: t('pipeline.branched.verifyChecks.podRestart'),
          ok: verifyOutcomeMode !== 'unrecovered' && liveRestartsNum === 0,
          failText: `${liveRestartsNum} restarts`,
          okText: `Ready (${podCount}p)`,
        },
      ];

  const renderAnimatedEdge = (edge, widthActive = 2.6, widthIdle = 1.4, dur = '1.75s') => {
    const suppressAnim = Boolean(edge.suppressAnimation);
    const isVisualActive = Boolean(edge.active && !suppressAnim);
    let resolvedMarker = undefined;
    if (edge.hasArrow && isVisualActive) resolvedMarker = 'url(#d2-arrow-rule)';
    else if (edge.id === 'd2-sv-to-log-agent') resolvedMarker = isVisualActive ? 'url(#d2-arrow-log)' : 'url(#d2-arrow-idle)';
    else if (edge.id === 'd2-sv-to-k8s-agent') resolvedMarker = isVisualActive ? 'url(#d2-arrow-k8s)' : 'url(#d2-arrow-idle)';
    return (
      <g key={edge.id} data-testid={edge.id} data-active={edge.active ? 'true' : 'false'}>
        <path
          d={edge.pathD}
          fill="none"
          stroke={isVisualActive ? edge.color : edge.secondary ? '#94A3B8' : '#CBD5E1'}
          strokeWidth={isVisualActive ? widthActive : edge.secondary ? 1.8 : widthIdle}
          strokeLinecap="round"
          strokeDasharray={isVisualActive ? 'none' : edge.secondary ? '5 3' : '4 3'}
          opacity={
            isVisualActive
              ? 1
              : edge.idleOpacity !== undefined
                ? edge.idleOpacity
                : edge.secondary
                  ? 0.85
                  : flowState.isFlowActive && !isCalmAuditCooldown
                    ? 0.65
                    : 0.82
          }
          markerEnd={resolvedMarker}
        />
        {(edge.active || edge.animating) && !suppressAnim && (
          <circle r={isVisualActive ? '4' : '3.2'} fill={edge.color}>
            <animateMotion path={edge.pathD} dur={isVisualActive ? dur : '2.7s'} repeatCount="indefinite" />
          </circle>
        )}
      </g>
    );
  };

  // Vẽ dây xám nền trước, dây màu luồng chính đang hoạt động đè lên trên để không bị cắt nét
  const renderEdgeLayer = (edges, widthActive, widthIdle, dur) => (
    <>
      {edges.filter((e) => !e.active).map((e) => renderAnimatedEdge(e, widthActive, widthIdle, dur))}
      {edges.filter((e) => e.active).map((e) => renderAnimatedEdge(e, widthActive, widthIdle, dur))}
    </>
  );

  // Stage Pills bám gọn đúng ngay trên đầu từng cột thẻ!
  const stagePills = [
    {
      step: '00',
      label: t('pipeline.branched.pills.00'),
      x: SV_X,
      w: SV_W,
      top: SV_Y - 36,
      color: '#0F172A',
      bg: '#F1F5F9',
      border: '#CBD5E1',
      testId: 'd2-pill-00',
    },
    {
      step: '01',
      label: t('pipeline.branched.pills.01'),
      x: M_X,
      w: M_W,
      top: (isTelemetryExpanded ? M_START_Y : M_COMPACT_Y) - 36,
      color: '#059669',
      bg: '#ECFDF5',
      border: '#A7F3D0',
      isOpen: isTelemetryExpanded,
      onToggle: onToggleTelemetry,
    },
    {
      step: '02',
      label: t('pipeline.branched.pills.02'),
      x: HUB_X,
      w: HUB_W,
      top: HUB_Y - 36,
      color: '#2563EB',
      bg: '#EFF6FF',
      border: '#BFDBFE',
    },
    {
      step: 'RULE',
      label: t('pipeline.branched.pills.RULE'),
      x: isRuleExpanded ? RULE_ROW_X : RULE_COMPACT_X,
      w: isRuleExpanded ? RULE_ROW_TOTAL_W : RULE_COMPACT_W,
      top: isRuleExpanded ? RULE_ROW_Y - 134 : RULE_COMPACT_Y - 36,
      color: '#EA580C',
      bg: '#FFF7ED',
      border: '#FED7AA',
      isOpen: isRuleExpanded,
      onToggle: onToggleRule,
    },
    {
      step: '03',
      label: t('pipeline.branched.pills.03'),
      x: R_X,
      w: R_W,
      top: (isRisksExpanded ? R_START_Y : R_COMPACT_Y) - 36,
      color: '#DC2626',
      bg: '#FEF2F2',
      border: '#FECACA',
      isOpen: isRisksExpanded,
      onToggle: onToggleRisks,
    },
    {
      step: '04A',
      label: t('pipeline.branched.pills.04A'),
      x: AG_X,
      w: AG_W,
      top: AG_START_Y - 36,
      color: '#2563EB',
      bg: '#EFF6FF',
      border: '#BFDBFE',
    },
    {
      step: '04B',
      label: t('pipeline.branched.pills.04B'),
      x: RC_X,
      w: RC_W,
      top: (isCausesExpanded ? RC_START_Y : RC_COMPACT_Y) - 36,
      color: '#7C3AED',
      bg: '#F5F3FF',
      border: '#DDD6FE',
      isOpen: isCausesExpanded,
      onToggle: onToggleCauses,
    },
    {
      step: '05',
      label: t('pipeline.branched.pills.05'),
      x: PL_X,
      w: PL_W,
      top: PL_Y - 36,
      color: '#D97706',
      bg: '#FFFBEB',
      border: '#FDE68A',
    },
    {
      step: '06A',
      label: t('pipeline.branched.pills.06A'),
      x: AC_X,
      w: AC_W,
      top: (isActionsExpanded ? AC_START_Y : AC_COMPACT_Y) - 36,
      color: '#0F766E',
      bg: '#F0FDFA',
      border: '#99F6E4',
      isOpen: isActionsExpanded,
      onToggle: onToggleActions,
    },
    {
      step: '06B',
      label: t('pipeline.branched.pills.06B'),
      x: GT_X,
      w: GT_W,
      top: GT_START_Y - 36,
      color: '#B45309',
      bg: '#FFF7ED',
      border: '#FED7AA',
    },
    {
      step: '07',
      label: t('pipeline.branched.pills.07'),
      x: VF_X,
      w: VF_W,
      top: VF_Y - 36,
      color: '#0284C7',
      bg: '#F0F9FF',
      border: '#BAE6FD',
    },
  ];

  return (
    <div data-testid="branched-pipeline-section">
      {/* Stage Header Pills bám ngay trên đầu từng cột */}
      {stagePills.map((col) => (
        <div key={col.step} style={{ position: 'absolute', left: `${col.x}px`, top: `${col.top}px`, width: `${col.w}px`, display: 'flex', justifyContent: 'center', zIndex: 14, pointerEvents: col.onToggle ? 'auto' : 'none' }}>
          <span
            data-testid={col.testId || (col.onToggle ? `d2-pill-${col.step}` : undefined)}
            onMouseDown={col.onToggle ? (e) => e.stopPropagation() : undefined}
            onClick={col.onToggle}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '4px 11px', borderRadius: '999px', backgroundColor: col.bg, border: `1px solid ${col.border}`, color: col.color, fontSize: '0.66rem', fontWeight: 800, letterSpacing: '0.03em', whiteSpace: 'nowrap', boxShadow: '0 2px 6px rgba(15, 23, 42, 0.04)', cursor: col.onToggle ? 'pointer' : 'default' }}
          >
            <span style={{ opacity: 0.7 }}>{col.step}</span>
            <span>{col.label}</span>
            {col.onToggle && (
              <span style={{ marginLeft: '2px', padding: '0 5px', borderRadius: '999px', backgroundColor: '#FFFFFF', border: `1px solid ${col.border}`, fontSize: '0.6rem', fontWeight: 800 }}>
                {col.isOpen ? t('pipeline.branched.compactBtn') : t('pipeline.branched.expandBtn')}
              </span>
            )}
          </span>
        </div>
      ))}

      {/* ============================================================ */}
      {/* SVG ĐƯỜNG NỐI TOÀN LUỒNG SƠ ĐỒ 2                             */}
      {/* ============================================================ */}
      <svg style={{ position: 'absolute', top: 0, left: 0, width: `${canvasWidth}px`, height: `${FEEDBACK_ESCALATE_Y + 45}px`, pointerEvents: 'none', zIndex: 1 }}>
        <defs>
          <marker id="d2-arrow-feedback" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#0284C7" />
          </marker>
          <marker id="d2-arrow-escalate" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#DC2626" />
          </marker>
          <marker id="d2-arrow-rule" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill={isRuleActiveAny ? '#EA580C' : '#94A3B8'} />
          </marker>
          <marker id="d2-arrow-log" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#D97706" />
          </marker>
          <marker id="d2-arrow-k8s" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#059669" />
          </marker>
          <marker id="d2-arrow-idle" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#CBD5E1" />
          </marker>
        </defs>

        {renderEdgeLayer(edgesServiceToTelemetry, 2.5, 1.7, '2.2s')}
        {renderEdgeLayer(edgesServiceToAgents, 2.5, 1.55, '2.6s')}
        {renderEdgeLayer(edgesMetricsToHub, 2.5, 1.8, '2.5s')}
        {renderEdgeLayer(edgesMetricsToRules, 2.4, 1.4, '2.1s')}
        {renderEdgeLayer(edgesHubToRisks, 2.6, 1.7, '1.8s')}
        {renderEdgeLayer(edgesRulesToAgents, 2.7, 1.4, '1.65s')}
        {renderEdgeLayer(edgesSignalsToAgents, 2.6, 1.4, '1.7s')}
        {renderEdgeLayer(edgesAgentsToCauses, 2.8, 1.4, '1.6s')}
        {renderEdgeLayer(edgesCausesToPolicy, 3.0, 1.4, '1.5s')}
        {renderEdgeLayer(edgesPolicyToActions, 3.0, 1.4, '1.5s')}
        {renderEdgeLayer(edgesActionsToGates, 2.8, 1.45, '1.6s')}
        {renderEdgeLayer(edgesGatesToVerify, 2.8, 1.45, '1.6s')}

        {/* Nhánh Vòng lặp 1 (Xanh): Đã phục hồi -> Cột 00 Service */}
        <path d={d2FeedbackResolvePath} fill="none" stroke={flowState.isFlowActive && !isUnrecoveredLoop && !isCalmAuditCooldown ? '#0284C7' : '#38BDF8'} strokeWidth={flowState.isFlowActive && !isUnrecoveredLoop && !isCalmAuditCooldown ? 2.6 : 1.7} strokeDasharray={flowState.isFlowActive && !isUnrecoveredLoop && !isCalmAuditCooldown ? 'none' : '6 4'} strokeLinecap="round" markerEnd="url(#d2-arrow-feedback)" opacity={isUnrecoveredLoop ? 0.42 : 0.9} />
        {flowState.isFlowActive && !isUnrecoveredLoop && !isCalmAuditCooldown && (
          <circle r="4.2" fill="#0284C7">
            <animateMotion path={d2FeedbackResolvePath} dur="4.4s" repeatCount="indefinite" />
          </circle>
        )}

        {/* Nhánh Vòng lặp 2 (Đỏ): Chưa phục hồi -> Cột 04B Re-RCA */}
        <path d={d2FeedbackEscalatePath} fill="none" stroke={isUnrecoveredLoop ? '#DC2626' : '#FCA5A5'} strokeWidth={isUnrecoveredLoop ? 2.8 : 1.5} strokeDasharray={isUnrecoveredLoop ? 'none' : '6 4'} strokeLinecap="round" markerEnd="url(#d2-arrow-escalate)" opacity={isUnrecoveredLoop ? 1 : 0.55} />
        {isUnrecoveredLoop && (
          <circle r="4.5" fill="#DC2626">
            <animateMotion path={d2FeedbackEscalatePath} dur="3.4s" repeatCount="indefinite" />
          </circle>
        )}
      </svg>

      {/* Nhãn chú thích 2 rãnh thu thập Log & K8s Event từ 00 Service (Cách A) */}
      <div data-testid="d2-collector-log-rail" style={{ position: 'absolute', left: `${Math.round(HUB_X + HUB_W / 2)}px`, top: `${LOG_COLLECT_BUS_Y - 10}px`, transform: 'translateX(-50%)', zIndex: 8, pointerEvents: 'none' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '2px 10px', borderRadius: '999px', backgroundColor: isLogCollectorActive ? '#FFFBEB' : 'rgba(255, 255, 255, 0.96)', border: `1px solid ${isLogCollectorActive ? '#F59E0B' : '#FDE68A'}`, color: isLogCollectorActive ? '#B45309' : '#D97706', fontSize: '0.6rem', fontWeight: 700, whiteSpace: 'nowrap', boxShadow: '0 2px 5px rgba(15, 23, 42, 0.04)' }}>
          {t('pipeline.branched.logRail')}
        </span>
      </div>

      <div data-testid="d2-collector-k8s-rail" style={{ position: 'absolute', left: `${Math.round(HUB_X + HUB_W / 2)}px`, top: `${EVENT_COLLECT_BUS_Y - 10}px`, transform: 'translateX(-50%)', zIndex: 8, pointerEvents: 'none' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '2px 10px', borderRadius: '999px', backgroundColor: isK8sCollectorActive ? '#ECFDF5' : 'rgba(255, 255, 255, 0.96)', border: `1px solid ${isK8sCollectorActive ? '#10B981' : '#A7F3D0'}`, color: isK8sCollectorActive ? '#047857' : '#059669', fontSize: '0.6rem', fontWeight: 700, whiteSpace: 'nowrap', boxShadow: '0 2px 5px rgba(15, 23, 42, 0.04)' }}>
          {t('pipeline.branched.k8sRail')}
        </span>
      </div>

      {/* ============================================================ */}
      {/* CỘT 00: TARGET SERVICE / WORKLOAD MỤC TIÊU                   */}
      {/* ============================================================ */}
      <div
        data-testid="d2-service-node"
        style={{
          position: 'absolute',
          left: `${SV_X}px`,
          top: `${SV_Y}px`,
          width: `${SV_W}px`,
          height: `${SV_H}px`,
          backgroundColor: '#FFFFFF',
          borderRadius: '14px',
          border: `1px solid ${flowState.isFlowActive ? '#FECACA' : 'rgba(226, 232, 240, 0.95)'}`,
          boxShadow: flowState.isFlowActive ? '0 8px 22px rgba(239, 68, 68, 0.14)' : '0 4px 14px rgba(15, 23, 42, 0.06)',
          padding: '12px 13px',
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          zIndex: 13,
        }}
      >
        {/* 3 cổng xuất tương ứng 3 luồng thu thập + 1 cổng đáy nhận vòng lặp hồi tiếp */}
        <div style={{ position: 'absolute', right: '-6px', top: '96px', transform: 'translateY(-50%)', width: '11px', height: '11px', borderRadius: '50%', backgroundColor: '#10B981', border: '2px solid #FFFFFF' }} />
        <div style={{ position: 'absolute', right: '-6px', top: '206px', transform: 'translateY(-50%)', width: '11px', height: '11px', borderRadius: '50%', backgroundColor: isLogCollectorActive ? '#D97706' : '#F59E0B', border: '2px solid #FFFFFF' }} />
        <div style={{ position: 'absolute', right: '-6px', top: '238px', transform: 'translateY(-50%)', width: '11px', height: '11px', borderRadius: '50%', backgroundColor: '#059669', border: '2px solid #FFFFFF' }} />
        <div style={{ position: 'absolute', bottom: '-6px', left: '50%', transform: 'translateX(-50%)', width: '11px', height: '11px', borderRadius: '50%', backgroundColor: '#0284C7', border: '2px solid #FFFFFF' }} />

        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', marginBottom: '5px' }}>
            <span style={{ fontSize: '0.6rem', fontWeight: 800, color: '#475569', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <Server size={12} /> K8S WORKLOAD
            </span>
            <span style={{ fontSize: '0.58rem', fontWeight: 800, padding: '1px 7px', borderRadius: '999px', backgroundColor: !isAgentConnected ? '#F1F5F9' : flowState.isFlowActive ? '#FEE2E2' : '#ECFDF5', color: !isAgentConnected ? '#64748B' : flowState.isFlowActive ? '#DC2626' : '#059669' }}>
              {isSimulating ? t('pipeline.branched.serviceNode.simFault') : isAgentConnected ? t('pipeline.branched.serviceNode.podOnline', { count: podCount }) : t('pipeline.branched.serviceNode.offline')}
            </span>
          </div>
          <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#0F172A', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={selectedService}>
            {selectedService}
          </div>
          <div style={{ fontSize: '0.63rem', color: '#64748B', marginTop: '2px' }}>
            {t('pipeline.branched.serviceNode.sourcesTitle')}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '0.65rem' }}>
          <div style={{ padding: '5px 8px', borderRadius: '8px', backgroundColor: '#ECFDF5', border: '1px solid #A7F3D0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontWeight: 800, color: '#065F46' }}>1. Metrics &amp; Probe</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.6rem', color: '#059669', fontWeight: 700 }}>→ 01</span>
          </div>
          <div style={{ padding: '5px 8px', borderRadius: '8px', backgroundColor: isLogCollectorActive ? '#FEF3C7' : '#FFFBEB', border: `1px solid ${isLogCollectorActive ? '#F59E0B' : '#FDE68A'}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontWeight: 800, color: '#92400E' }}>2. Pod Logs</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.6rem', color: '#D97706', fontWeight: 700 }}>→ Log</span>
          </div>
          <div style={{ padding: '5px 8px', borderRadius: '8px', backgroundColor: isK8sCollectorActive ? '#D1FAE5' : '#F0FDF4', border: `1px solid ${isK8sCollectorActive ? '#10B981' : '#BBF7D0'}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontWeight: 800, color: '#065F46' }}>3. K8s Events</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.6rem', color: '#059669', fontWeight: 700 }}>→ K8s</span>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '6px', borderTop: '1px solid #F1F5F9', fontSize: '0.62rem', fontWeight: 700, color: '#0284C7' }}>
          <span>{t('pipeline.branched.serviceNode.feedbackFooter')}</span>
          <span>↻ 07</span>
        </div>
      </div>

      {/* ============================================================ */}
      {/* CỘT 01: 8 METRIC INPUT CARDS (XẾP DỌC)                       */}
      {/* ============================================================ */}
      {isTelemetryExpanded ? (
        metricConfigs.map((cfg, idx) => {
          const mState = effectiveMetricState(cfg);
          const IconComp = cfg.icon;
          const nodeY = M_START_Y + idx * (M_H + M_GAP);
          const isFocusedMetric = selectedMetricKey === cfg.key;

          return (
            <div
              key={cfg.key}
              data-testid={`d2-metric-${cfg.key}`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onSelectMetricKey && onSelectMetricKey(isFocusedMetric ? null : cfg.key)}
              title={t('pipeline.canvas.aiHub.clickToCycleHint')}
              style={{
                position: 'absolute',
                left: `${M_X}px`,
                top: `${nodeY}px`,
                width: `${M_W}px`,
                height: `${M_H}px`,
                backgroundColor: isFocusedMetric ? cfg.bgColor : mState.isSimTriggered ? '#FEF2F2' : '#FFFFFF',
                borderRadius: '9px',
                border: `${isFocusedMetric ? '2px' : '1.5px'} solid ${isFocusedMetric ? cfg.color : mState.isWarning ? '#EF4444' : '#E2E8F0'}`,
                boxShadow: isFocusedMetric
                  ? `0 6px 16px ${cfg.color}30`
                  : mState.isWarning
                    ? '0 4px 12px rgba(239, 68, 68, 0.16)'
                    : '0 2px 8px rgba(15, 23, 42, 0.04)',
                display: 'flex',
                alignItems: 'center',
                padding: '0 9px',
                gap: '8px',
                zIndex: isFocusedMetric ? 14 : 10,
                cursor: 'pointer',
                transition: 'border-color 0.15s, box-shadow 0.15s, background-color 0.15s',
              }}
            >
              <div style={{ width: '28px', height: '28px', borderRadius: '7px', backgroundColor: cfg.bgColor, border: `1px solid ${cfg.borderColor}`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: cfg.color }}>
                <IconComp size={15} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '0.52rem', fontWeight: 700, color: isFocusedMetric ? cfg.color : '#94A3B8', textTransform: 'uppercase' }}>
                  {isFocusedMetric ? 'Đang lọc biểu đồ' : 'Metric Input'}
                </div>
                <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#1E293B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{cfg.label}</div>
                <div style={{ fontSize: '0.6rem', fontFamily: 'var(--font-mono)', color: mState.isWarning ? '#DC2626' : '#64748B' }}>
                  {mState.isSimTriggered ? t('pipeline.branched.metricSimTriggered') : `${mState.latest} ${cfg.unit} • ${t('predictions.telemetryChart.avgShort')} ${mState.avg}`}
                </div>
              </div>
              <div style={{ position: 'absolute', right: '-7px', top: '50%', transform: 'translateY(-50%)', width: '14px', height: '14px', borderRadius: '50%', backgroundColor: isFocusedMetric ? cfg.color : '#FFFFFF', border: `2px solid ${isFocusedMetric ? cfg.color : mState.isWarning ? '#EF4444' : '#94A3B8'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.6rem', fontWeight: 700, color: isFocusedMetric ? '#FFFFFF' : '#64748B' }}>+</div>
            </div>
          );
        })
      ) : (
        <div data-testid="d2-telemetry-compact" onMouseDown={(e) => e.stopPropagation()} onClick={onToggleTelemetry} style={{ position: 'absolute', left: `${M_X}px`, top: `${M_COMPACT_Y}px`, width: `${M_W}px`, height: `${M_COMPACT_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: `1px solid ${warningMetricItemsCount > 0 ? '#FCA5A5' : '#CBD5E1'}`, boxShadow: '0 4px 14px rgba(15, 23, 42, 0.06)', padding: '12px 13px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', cursor: 'pointer', zIndex: 12 }}>
          <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: '#10B981', border: '2px solid #FFFFFF' }} />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
              <span style={{ fontSize: '0.625rem', fontWeight: 800, color: '#059669' }}>METRIC INPUT</span>
              <span style={{ fontSize: '0.6rem', fontWeight: 800, padding: '1px 6px', borderRadius: '999px', backgroundColor: warningMetricItemsCount > 0 ? '#FEF3C7' : '#ECFDF5', color: warningMetricItemsCount > 0 ? '#B45309' : '#059669' }}>
                {warningMetricItemsCount > 0 ? t('pipeline.canvas.compactMetrics.warningCount', { count: warningMetricItemsCount }) : t('pipeline.canvas.compactMetrics.stableCount', { count: metricConfigs.length, total: metricConfigs.length })}
              </span>
            </div>
            <div style={{ fontSize: '0.86rem', fontWeight: 800, color: '#0F172A' }}>{t('pipeline.canvas.compactMetrics.title')}</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '0.72rem', fontFamily: 'var(--font-mono)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: '#64748B' }}>CPU / RAM</span><span style={{ fontWeight: 700, color: '#0F172A' }}>{liveCpuVal.toFixed(1)}% / {liveRamVal.toFixed(1)}%</span></div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: '#64748B' }}>Latency</span><span style={{ fontWeight: 700, color: liveLatVal > 200 ? '#DC2626' : '#7C3AED' }}>{liveLatVal.toFixed(0)} ms</span></div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: '#64748B' }}>Req/s • 5xx</span><span style={{ fontWeight: 700, color: live5xxVal > 5 ? '#DC2626' : '#0891B2' }}>{liveReqVal.toFixed(1)} • {live5xxVal.toFixed(1)}%</span></div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: '#64748B' }}>Restarts • Pods</span><span style={{ fontWeight: 700, color: '#6366F1' }}>{t('pipeline.canvas.compactMetrics.restartsVal', { restarts: liveMetrics.pod_restart_count?.latest ?? 0, pods: liveMetrics.replica_count?.latest ?? podCount ?? 1 })}</span></div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '7px', borderTop: '1px solid #F1F5F9', fontSize: '0.68rem', fontWeight: 800, color: '#059669' }}>
            <span>{t('pipeline.canvas.compactMetrics.clickToExpand')}</span>
            <span style={{ padding: '1px 7px', borderRadius: '999px', backgroundColor: '#ECFDF5', border: '1px solid #A7F3D0' }}>+8</span>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* CỘT 02 (LÀN DƯỚI): AI ANALYSIS & HEALTH ASSESSMENT           */}
      {/* ============================================================ */}
      <div style={{ position: 'absolute', left: `${HUB_X}px`, top: `${HUB_Y}px`, width: `${HUB_W}px`, height: `${HUB_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: isRiskDetected || isSimulating ? '1.5px solid #F87171' : '1.5px solid #CBD5E1', boxShadow: isRiskDetected || isSimulating ? '0 10px 25px -5px rgba(239, 68, 68, 0.18)' : '0 8px 20px -4px rgba(15, 23, 42, 0.08)', overflow: 'hidden', display: 'flex', flexDirection: 'column', zIndex: 15 }}>
        <div style={{ padding: '9px 12px', backgroundColor: '#F8FAFC', borderBottom: '1px solid #E2E8F0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <div style={{ width: '22px', height: '22px', borderRadius: '6px', backgroundColor: '#EFF6FF', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#2563EB' }}><Sparkles size={13} /></div>
            <span style={{ fontSize: '0.78125rem', fontWeight: 700, color: '#1E293B' }}>AI Analysis & Health Assessment</span>
          </div>
          <span style={{ fontSize: '0.6875rem', fontFamily: 'var(--font-mono)', padding: '2px 7px', borderRadius: '4px', backgroundColor: isSimulating ? '#EDE9FE' : !isAgentConnected ? '#F1F5F9' : currentActiveStep < totalSteps ? '#FEF3C7' : '#DCFCE7', color: isSimulating ? '#6D28D9' : !isAgentConnected ? '#64748B' : currentActiveStep < totalSteps ? '#D97706' : '#15803D', fontWeight: 700 }}>
            {isSimulating ? t('pipeline.branched.causeCard.simulating') : isAgentConnected ? t('pipeline.canvas.aiHub.stepsProgress', { step: currentActiveStep, total: totalSteps }) : t('pipeline.canvas.aiHub.stepsProgress', { step: 0, total: totalSteps })}
          </span>
        </div>

        <TelemetryHubChart
          variantPrefix="d2"
          width={396}
          height={176}
          metricConfigs={metricConfigs}
          effectiveTimesteps={effectiveTimesteps}
          podCount={podCount}
          isAgentConnected={isAgentConnected}
          activeSweepIdx={activeSweepIdx}
          currentStepLabel={currentStepLabel}
          baseChartMaxY={chartMaxY}
          selectedMetricKey={selectedMetricKey}
          onSelectMetricKey={onSelectMetricKey}
          onCycleMetricKey={onCycleMetricKey}
        />

        <div style={{ padding: '10px 14px', textAlign: 'center', borderTop: '1px solid #F1F5F9', marginTop: 'auto', backgroundColor: '#FAFAFA' }}>
          <div style={{ fontSize: '0.8125rem', fontWeight: 700, color: '#0F172A' }}>{t('pipeline.canvas.aiHub.analyzeFooter', { service: selectedService })}</div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 10px', borderRadius: '16px', backgroundColor: isSimulating || isRiskDetected ? '#FEE2E2' : '#E0F2FE', color: isSimulating || isRiskDetected ? '#991B1B' : '#0369A1', fontSize: '0.6875rem', fontWeight: 700, fontFamily: 'var(--font-mono)', marginTop: '6px' }}>
            <span>{isScaleDownOptimization ? t('pipeline.canvas.aiHub.optScore') : t('pipeline.canvas.aiHub.riskScore')}</span>
            <strong>{isSimulating ? 'DEMO_TRIGGERED' : `${rawRiskScore.toFixed(4)} (${isScaleDownOptimization ? 'SCALE_DOWN_OPT' : isPredictionHealthy ? 'HEALTHY' : prediction?.status || 'HEALTHY'})`}</strong>
          </div>
        </div>
        <div style={{ position: 'absolute', right: '-9px', top: '50%', transform: 'translateY(-50%)', width: '18px', height: '18px', borderRadius: '50%', backgroundColor: '#3B82F6', border: '2px solid #FFFFFF', zIndex: 20 }} />
      </div>

      {/* ============================================================ */}
      {/* HÀNG NGANG RULE ENGINE (6 THẺ R1..R6 NẰM NGANG PHÍA TRÊN)   */}
      {/* ============================================================ */}
      {isRuleExpanded ? (
        effectiveRuleChecks.map((rule, idx) => {
          const ruleX = RULE_ROW_X + idx * (RULE_CARD_W + RULE_CARD_GAP);
          const isTrig = rule.effectiveTriggered;
          const spec = RULE_AGENT_MAP[rule.id] || { sourceMetrics: [], agents: ['metrics', 'k8s_event'] };
          const inCount = isTelemetryExpanded ? Math.max((spec.sourceMetrics || []).length, 1) : 1;
          const outCount = Math.max((spec.agents || []).length, 1);
          return (
            <div
              key={rule.id}
              data-testid={`d2-rule-${rule.id}`}
              style={{
                position: 'absolute',
                left: `${ruleX}px`,
                top: `${RULE_ROW_Y}px`,
                width: `${RULE_CARD_W}px`,
                height: `${RULE_ROW_H}px`,
                backgroundColor: isTrig ? '#FEF2F2' : '#FFFFFF',
                borderRadius: '11px',
                border: `1.5px solid ${isTrig ? '#EF4444' : '#FED7AA'}`,
                boxShadow: isTrig ? '0 6px 14px rgba(239, 68, 68, 0.16)' : '0 2px 8px rgba(15, 23, 42, 0.04)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                padding: '9px 10px',
                zIndex: 12,
                boxSizing: 'border-box',
              }}
            >
              {/* Cổng ra trên (khớp chính xác từng sợi tới Agents) & cổng vào dưới (từ Metrics) */}
              {Array.from({ length: outCount }).map((_, pIdx) => (
                <div
                  key={`out-${pIdx}`}
                  style={{
                    position: 'absolute',
                    left: `${Math.round(RULE_CARD_W * 0.5 + (pIdx - (outCount - 1) / 2) * 26)}px`,
                    top: '-4.5px',
                    transform: 'translateX(-50%)',
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: isTrig ? '#EA580C' : '#FFFFFF',
                    border: `2px solid ${isTrig ? '#EA580C' : '#FB923C'}`,
                  }}
                />
              ))}
              {Array.from({ length: inCount }).map((_, pIdx) => (
                <div
                  key={`in-${pIdx}`}
                  style={{
                    position: 'absolute',
                    left: `${Math.round(RULE_CARD_W * 0.5 + (pIdx - (inCount - 1) / 2) * 32)}px`,
                    bottom: '-4.5px',
                    transform: 'translateX(-50%)',
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: isTrig ? '#EA580C' : '#FFFFFF',
                    border: `2px solid ${isTrig ? '#EA580C' : '#FB923C'}`,
                  }}
                />
              ))}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.67rem', fontWeight: 800, color: isTrig ? '#B91C1C' : '#1E293B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                  <Zap size={11} style={{ color: isTrig ? '#DC2626' : '#EA580C', flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{rule.name}</span>
                </span>
                <span style={{ fontSize: '0.56rem', fontWeight: 800, fontFamily: 'var(--font-mono)', color: isTrig ? '#DC2626' : '#059669', flexShrink: 0 }}>
                  {isTrig && isSimulating ? t('pipeline.branched.ruleViolated') : rule.value}
                </span>
              </div>

              <div style={{ fontSize: '0.57rem', fontFamily: 'var(--font-mono)', color: isTrig ? '#9A3412' : '#64748B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', paddingTop: '4px', borderTop: '1px solid #F8FAFC' }}>
                {rule.cond}
              </div>
            </div>
          );
        })
      ) : (
        <div
          data-testid="d2-rule-compact"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={onToggleRule}
          style={{
            position: 'absolute',
            left: `${RULE_COMPACT_X}px`,
            top: `${RULE_COMPACT_Y}px`,
            width: `${RULE_COMPACT_W}px`,
            height: `${RULE_COMPACT_H}px`,
            backgroundColor: '#FFFFFF',
            borderRadius: '14px',
            border: `1px solid ${isRuleActiveAny ? '#FB923C' : '#FED7AA'}`,
            boxShadow: isRuleActiveAny ? '0 8px 20px rgba(234, 88, 12, 0.16)' : '0 4px 14px rgba(15, 23, 42, 0.06)',
            padding: '0 16px',
            boxSizing: 'border-box',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            cursor: 'pointer',
            zIndex: 12,
          }}
        >
          <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: '#EA580C', border: '2px solid #FFFFFF' }} />
          <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isRuleActiveAny ? '#EA580C' : '#F59E0B', border: '2px solid #FFFFFF' }} />

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <div style={{ width: '28px', height: '28px', borderRadius: '8px', backgroundColor: isRuleActiveAny ? '#FEE2E2' : '#FFF7ED', border: `1px solid ${isRuleActiveAny ? '#FCA5A5' : '#FED7AA'}`, color: isRuleActiveAny ? '#DC2626' : '#EA580C', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Zap size={14} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#0F172A', whiteSpace: 'nowrap' }}>
                {t('pipeline.branched.ruleCompactTitle')}
              </div>
              <div style={{ fontSize: '0.68rem', color: isRuleActiveAny ? '#DC2626' : '#64748B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {isRuleActiveAny
                  ? t('pipeline.branched.ruleCompactActive', { ids: effectiveRuleChecks.filter((r) => r.effectiveTriggered).map((r) => r.id).join(', ') })
                  : 'CPU, Traffic Surge, RAM/OOM, HTTP 5xx, Pod Instability, Disk Saturation'}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <span style={{ fontSize: '0.68rem', fontWeight: 800, padding: '3px 10px', borderRadius: '999px', backgroundColor: isRuleActiveAny ? '#FEE2E2' : '#ECFDF5', color: isRuleActiveAny ? '#DC2626' : '#059669' }}>
              {isRuleActiveAny ? t('pipeline.branched.ruleCompactViolatedCount', { count: effectiveRuleTriggerCount }) : t('pipeline.branched.ruleCompactSafeCount')}
            </span>
            <span style={{ padding: '4px 10px', borderRadius: '999px', backgroundColor: '#FFF7ED', border: '1px solid #FDBA74', fontSize: '0.68rem', fontWeight: 800, color: '#EA580C' }}>
              {t('pipeline.branched.ruleCompactExpand')}
            </span>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* CỘT 03 (LÀN DƯỚI): 7 ĐẦU RỦI RO AI (XẾP DỌC)                 */}
      {/* ============================================================ */}
      {isRisksExpanded ? (
        effectiveRiskItems.map((node, idx) => {
          const nodeY = R_START_Y + idx * (R_H + R_GAP);
          const isOpt = node.riskKey === 'SCALE_DOWN_CANDIDATE';
          const trigBorder = isOpt ? '#7DD3FC' : '#FCA5A5';
          const trigAccent = isOpt ? '#0284C7' : '#EF4444';
          return (
            <div key={node.id} data-testid={`d2-risk-${node.id}`} style={{ position: 'absolute', left: `${R_X}px`, top: `${nodeY}px`, width: `${R_W}px`, height: `${R_H}px`, backgroundColor: node.effectiveTriggered ? (isOpt ? '#F0F9FF' : '#FEF2F2') : '#FFFFFF', borderRadius: '9px', border: `1.5px solid ${node.effectiveTriggered ? trigBorder : '#E2E8F0'}`, boxShadow: node.effectiveTriggered ? '0 4px 12px rgba(239, 68, 68, 0.14)' : '0 2px 6px rgba(15, 23, 42, 0.04)', display: 'flex', alignItems: 'center', padding: '0 10px', gap: '8px', zIndex: 10 }}>
              <div style={{ width: '26px', height: '26px', borderRadius: '50%', backgroundColor: node.effectiveTriggered ? (isOpt ? '#E0F2FE' : '#FEE2E2') : '#F0FDF4', border: `1px solid ${node.effectiveTriggered ? trigBorder : '#BBF7D0'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: node.effectiveTriggered ? trigAccent : '#10B981', flexShrink: 0 }}>
                {node.effectiveTriggered ? (isOpt ? <Sparkles size={14} /> : <AlertTriangle size={14} />) : <CheckCircle2 size={14} />}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '0.7rem', fontWeight: 700, color: node.effectiveTriggered ? trigAccent : '#1E293B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.title}</div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.62rem', fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
                  <span style={{ color: node.effectiveTriggered ? trigAccent : '#64748B' }}>{t('pipeline.canvas.risks.threshold', { pct: node.thresholdPercent })}</span>
                  <strong style={{ color: node.effectiveTriggered ? trigAccent : '#10B981' }}>{node.displayPercent}</strong>
                </div>
              </div>
              <div style={{ position: 'absolute', right: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: node.effectiveTriggered ? trigAccent : '#FFFFFF', border: `2px solid ${node.effectiveTriggered ? trigAccent : '#94A3B8'}` }} />
            </div>
          );
        })
      ) : (
        <div data-testid="d2-risks-compact" onMouseDown={(e) => e.stopPropagation()} onClick={onToggleRisks} style={{ position: 'absolute', left: `${R_X}px`, top: `${R_COMPACT_Y}px`, width: `${R_W}px`, height: `${R_COMPACT_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: `1px solid ${triggeredRiskItemsCount > 0 ? '#FCA5A5' : '#CBD5E1'}`, boxShadow: '0 4px 14px rgba(15, 23, 42, 0.06)', padding: '12px 14px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', cursor: 'pointer', zIndex: 12 }}>
          <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: triggeredRiskItemsCount > 0 ? '#EF4444' : '#10B981', border: '2px solid #FFFFFF' }} />
          <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: triggeredRiskItemsCount > 0 ? '#EF4444' : '#94A3B8', border: '2px solid #FFFFFF' }} />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
              <span style={{ fontSize: '0.625rem', fontWeight: 800, color: triggeredRiskItemsCount > 0 ? '#DC2626' : '#059669' }}>{t('pipeline.canvas.risks.profileHeader')}</span>
              <span style={{ fontSize: '0.62rem', fontWeight: 800, padding: '1px 6px', borderRadius: '999px', backgroundColor: triggeredRiskItemsCount > 0 ? '#FEE2E2' : '#ECFDF5', color: triggeredRiskItemsCount > 0 ? '#DC2626' : '#059669' }}>
                {triggeredRiskItemsCount > 0 ? t('pipeline.canvas.risks.warningCount', { count: triggeredRiskItemsCount }) : t('pipeline.canvas.risks.safe')}
              </span>
            </div>
            <div style={{ fontSize: '0.86rem', fontWeight: 800, color: '#0F172A' }}>{t('pipeline.canvas.risks.title')}</div>
          </div>
          <div style={{ padding: '8px 10px', borderRadius: '10px', backgroundColor: triggeredRiskItemsCount > 0 ? '#FEF2F2' : '#F8FAFC', border: `1px solid ${triggeredRiskItemsCount > 0 ? '#FECACA' : '#E2E8F0'}` }}>
            <div style={{ fontSize: '0.6rem', fontWeight: 700, color: '#64748B' }}>{t('pipeline.canvas.risks.highestNow')}</div>
            <div style={{ fontSize: '0.74rem', fontWeight: 800, color: '#0F172A', marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {isSimulating && flowState.activeRisks.size > 0 ? Array.from(flowState.activeRisks).join(', ') : isAgentConnected ? topRiskEval?.title || t('pipeline.canvas.risks.stable') : t('pipeline.canvas.risks.disconnected')}
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '7px', borderTop: '1px solid #F1F5F9', fontSize: '0.68rem', fontWeight: 800, color: '#DC2626' }}>
            <span>{t('pipeline.canvas.risks.clickToExpand')}</span>
            <span style={{ padding: '1px 7px', borderRadius: '999px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA' }}>+7</span>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* CỘT 04A: 4 AGENT GOM NGỮ CẢNH ĐỘC LẬP                        */}
      {/* ============================================================ */}
      {branchedContextAgents.map((ag, idx) => {
        const AgIcon = ag.icon;
        const y = AG_START_Y + idx * (AG_H + AG_GAP);
        const isAgActive = flowState.isFlowActive && flowState.activeAgents.has(ag.id);
        const isAgCleanScanned = flowState.isFlowActive && !isSimulating && !isAgActive && isAgentConnected;
        const agCleanBadgeText = ag.id === 'log' || ag.id === 'k8s_event' ? t('pipeline.branched.agent.scannedZero') : t('pipeline.branched.agent.checked');
        const agCleanFooterText =
          ag.id === 'log' || ag.id === 'k8s_event'
            ? t('pipeline.branched.agent.checkedClean')
            : t('pipeline.branched.agent.checkedWithRole', { role: ag.role });

        const isAgCollectingOnly = Boolean(
          flowState.isGatheringRcaContext && !flowState.isFlowActive && isAgentConnected && !isSimulating
        );

        let subInfo = ag.detail;
        if (ag.id === 'metrics' && isAgentConnected && !isSimulating) subInfo = pipelineContext?.rcaAgentsSummary?.metricsSub || ag.role;
        else if (ag.id === 'log' && isAgentConnected && !isSimulating) subInfo = pipelineContext?.rcaAgentsSummary?.logSub || ag.role;
        else if (ag.id === 'k8s_event' && isAgentConnected && !isSimulating) subInfo = pipelineContext?.rcaAgentsSummary?.k8sEventSub || ag.role;
        else if (ag.id === 'history' && isAgentConnected && !isSimulating) subInfo = pipelineContext?.rcaAgentsSummary?.historySub || t('pipeline.branched.agent.historyFallback', { count: pipelineContext?.totalServiceIncidentsCount ?? 0 });

        const d2AgInspectorId = `agent:${ag.id}`;
        const isD2AgSelected = activeInspectorId === d2AgInspectorId;

        return (
          <div
            key={ag.id}
            data-testid={`d2-agent-${ag.id}`}
            data-inspector-trigger="true"
            role={onInspectAgent ? 'button' : undefined}
            tabIndex={onInspectAgent ? 0 : undefined}
            onMouseDown={(e) => e.stopPropagation()}
            onMouseEnter={(e) => {
              if (!onHoverAgent) return;
              e.stopPropagation();
              onHoverAgent(e, d2AgInspectorId);
            }}
            onMouseLeave={() => onLeaveAgent && onLeaveAgent(d2AgInspectorId)}
            onClick={(e) => {
              if (!onInspectAgent) return;
              e.stopPropagation();
              onInspectAgent(e, d2AgInspectorId);
            }}
            onKeyDown={(e) => {
              if (!onInspectAgent) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onInspectAgent(e, d2AgInspectorId);
              }
            }}
            style={{ position: 'absolute', left: `${AG_X}px`, top: `${y}px`, width: `${AG_W}px`, height: `${AG_H}px`, backgroundColor: '#FFFFFF', borderRadius: '12px', border: `1.5px solid ${isD2AgSelected ? ag.color : isAgActive && !isCalmAuditCooldown ? ag.color : '#CBD5E1'}`, boxShadow: isD2AgSelected ? `0 8px 20px ${ag.color}36` : isAgActive && !isCalmAuditCooldown ? `0 8px 20px ${ag.color}2E` : '0 3px 10px rgba(15, 23, 42, 0.05)', padding: '11px 13px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', opacity: flowState.isFlowActive && !isAgActive ? (isAgCleanScanned ? 0.8 : 0.56) : 1, zIndex: isD2AgSelected ? 16 : 12, cursor: onInspectAgent ? 'pointer' : 'default', transition: 'all 0.2s ease' }}
          >
            <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isAgActive && !isCalmAuditCooldown ? ag.color : '#94A3B8', border: '2px solid #FFFFFF' }} />
            {(ag.id === 'log' || ag.id === 'k8s_event') && (
              <div style={{ position: 'absolute', left: '-5px', top: '84px', transform: 'translateY(-50%)', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: isAgActive && !isCalmAuditCooldown ? ag.color : '#FFFFFF', border: `2px solid ${ag.color}` }} />
            )}
            <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isAgActive && !isCalmAuditCooldown ? ag.color : '#94A3B8', border: '2px solid #FFFFFF' }} />

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <div style={{ width: '28px', height: '28px', borderRadius: '8px', backgroundColor: ag.bg, border: `1px solid ${ag.border}`, color: ag.color, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><AgIcon size={15} /></div>
                <span style={{ fontSize: '0.8rem', fontWeight: 800, color: '#0F172A', whiteSpace: 'nowrap' }}>{ag.name}</span>
              </div>
              <span style={{ fontSize: '0.62rem', fontWeight: 800, padding: '2px 8px', borderRadius: '999px', backgroundColor: isAgActive ? ag.bg : isAgCollectingOnly ? '#FFFBEB' : isAgCleanScanned ? '#F8FAFC' : '#F1F5F9', border: isAgCollectingOnly ? '1px solid #FDE68A' : isAgCleanScanned ? '1px solid #E2E8F0' : 'none', color: isAgActive ? ag.color : isAgCollectingOnly ? '#B45309' : '#64748B' }}>
                {isAgActive ? t('pipeline.branched.agent.hasEvidence') : isAgCleanScanned ? agCleanBadgeText : isAgCollectingOnly ? t('pipeline.branched.agent.collecting') : t('pipeline.branched.agent.waiting')}
              </span>
            </div>

            <div style={{ fontSize: '0.69rem', color: '#475569', lineHeight: 1.35, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{subInfo}</div>
            <div style={{ fontSize: '0.62rem', fontFamily: 'var(--font-mono)', fontWeight: 700, color: isAgActive ? ag.color : isAgCollectingOnly ? '#B45309' : '#94A3B8' }}>
              {isAgActive ? t('pipeline.branched.agent.validEvidenceFooter') : isAgCleanScanned ? agCleanFooterText : isAgCollectingOnly ? t('pipeline.branched.agent.collectingFooter') : ag.role}
            </div>
          </div>
        );
      })}

      {/* ============================================================ */}
      {/* CỘT 04B: 16 NGUYÊN NHÂN GỐC                                  */}
      {/* ============================================================ */}
      {isCausesExpanded ? (
        branchedRootCauses.map((cause, idx) => {
          const y = RC_START_Y + idx * (RC_ITEM_H + RC_ITEM_GAP);
          const isSelectedOrActive = flowState.isFlowActive && flowState.activeCauseObj?.code === cause.code;
          const isSimTarget = simulatedCauseCode === cause.code;

          return (
            <div key={cause.code} data-testid={`d2-cause-${cause.code}`} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); onSelectSimulatedCause(cause.code); }} title={t('pipeline.branched.causeCard.clickToSim', { label: cause.labelVi, code: cause.code })} style={{ position: 'absolute', left: `${RC_X}px`, top: `${y}px`, width: `${RC_W}px`, height: `${RC_ITEM_H}px`, backgroundColor: isSelectedOrActive ? cause.bg : '#FFFFFF', borderRadius: '9px', border: `1.5px solid ${isSelectedOrActive ? cause.color : '#E2E8F0'}`, boxShadow: isSelectedOrActive ? `0 5px 14px ${cause.color}2B` : '0 1px 5px rgba(15, 23, 42, 0.04)', padding: '0 12px', boxSizing: 'border-box', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', cursor: 'pointer', zIndex: isSelectedOrActive ? 15 : 11, opacity: flowState.isFlowActive && !isSelectedOrActive ? 0.65 : 1, transition: 'all 0.16s ease' }}>
              <div style={{ position: 'absolute', left: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: isSelectedOrActive ? cause.color : '#CBD5E1', border: '1.5px solid #FFFFFF' }} />
              <div style={{ position: 'absolute', right: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: isSelectedOrActive ? cause.color : '#CBD5E1', border: '1.5px solid #FFFFFF' }} />

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <span style={{ fontSize: '0.64rem', fontWeight: 800, fontFamily: 'var(--font-mono)', color: isSelectedOrActive ? '#FFFFFF' : '#475569', backgroundColor: isSelectedOrActive ? cause.color : '#F1F5F9', borderRadius: '5px', padding: '2px 6px', flexShrink: 0 }}>
                  #{String(cause.index).padStart(2, '0')}
                </span>
                <span style={{ fontSize: '0.76rem', fontWeight: isSelectedOrActive ? 800 : 600, color: isSelectedOrActive ? '#0F172A' : '#1E293B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {cause.shortLabelVi}
                </span>
              </div>

              <span style={{ fontSize: '0.6rem', fontWeight: 800, padding: '2px 8px', borderRadius: '999px', backgroundColor: isSelectedOrActive ? '#FFFFFF' : '#F8FAFC', border: `1px solid ${isSelectedOrActive ? cause.color : '#E2E8F0'}`, color: isSelectedOrActive ? cause.color : '#64748B', flexShrink: 0 }}>
                {isSimTarget ? (isUnrecoveredLoop ? 'RE-RCA' : t('pipeline.branched.causeCard.simulating')) : isSelectedOrActive ? t('pipeline.branched.causeCard.running') : cause.policyBranch}
              </span>
            </div>
          );
        })
      ) : (
        <div data-testid="d2-causes-compact" onMouseDown={(e) => e.stopPropagation()} onClick={onToggleCauses} style={{ position: 'absolute', left: `${RC_X}px`, top: `${RC_COMPACT_Y}px`, width: `${RC_W}px`, height: `${RC_COMPACT_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: `1px solid ${flowState.isFlowActive && !isCalmAuditCooldown ? (flowState.activeCauseObj?.color || '#7C3AED') : '#CBD5E1'}`, boxShadow: flowState.isFlowActive && !isCalmAuditCooldown ? '0 10px 26px rgba(124, 58, 237, 0.16)' : '0 4px 14px rgba(15, 23, 42, 0.06)', padding: '15px 17px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', cursor: 'pointer', zIndex: 13 }}>
          <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isCalmAuditCooldown ? '#94A3B8' : (flowState.activeCauseObj?.color || '#7C3AED'), border: '2px solid #FFFFFF' }} />
          <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isCalmAuditCooldown ? '#94A3B8' : (flowState.activeCauseObj?.color || '#7C3AED'), border: '2px solid #FFFFFF' }} />
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <button
                type="button"
                data-testid="d2-agent-rca"
                data-inspector-trigger="true"
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => {
                  if (!onHoverAgent) return;
                  e.stopPropagation();
                  onHoverAgent(e, 'agent:rca');
                }}
                onMouseLeave={() => onLeaveAgent && onLeaveAgent('agent:rca')}
                onClick={(e) => {
                  if (!onInspectAgent) return;
                  e.stopPropagation();
                  onInspectAgent(e, 'agent:rca');
                }}
                style={{ fontSize: '0.68rem', fontWeight: 800, color: '#7C3AED', display: 'inline-flex', alignItems: 'center', gap: '5px', border: `1px solid ${activeInspectorId === 'agent:rca' ? '#7C3AED' : 'transparent'}`, background: activeInspectorId === 'agent:rca' ? '#F5F3FF' : 'transparent', borderRadius: '6px', padding: '1px 5px', cursor: onInspectAgent ? 'pointer' : 'inherit' }}
              >
                <Sparkles size={13} /> ROOTCAUSE AGENT
              </button>
              <span style={{ fontSize: '0.66rem', fontWeight: 800, padding: '2px 8px', borderRadius: '999px', backgroundColor: '#F5F3FF', color: '#6D28D9' }}>{t('pipeline.branched.causeCard.compactCount')}</span>
            </div>
            <div style={{ fontSize: '0.94rem', fontWeight: 800, color: '#0F172A' }}>{t('pipeline.branched.causeCard.compactTitle')}</div>
            <div style={{ fontSize: '0.73rem', color: '#64748B', marginTop: '4px', lineHeight: 1.4 }}>{t('pipeline.branched.causeCard.compactDesc')}</div>
          </div>
          <div style={{ padding: '10px 12px', borderRadius: '10px', backgroundColor: flowState.activeCauseObj ? flowState.activeCauseObj.bg : flowState.isGatheringRcaContext ? '#FFFBEB' : '#F0FDF4', border: `1px solid ${flowState.activeCauseObj ? `${flowState.activeCauseObj.color}55` : flowState.isGatheringRcaContext ? '#FDE68A' : '#BBF7D0'}` }}>
            <div style={{ fontSize: '0.64rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase' }}>
              {isUnrecoveredLoop ? t('pipeline.branched.causeCard.reRcaHeader') : flowState.isSimulated ? t('pipeline.branched.causeCard.simHeader') : flowState.isFlowActive ? t('pipeline.branched.causeCard.liveHeader') : flowState.isGatheringRcaContext ? t('pipeline.branched.causeCard.gatheringHeader') : t('pipeline.branched.causeCard.currentStateHeader')}
            </div>
            <div style={{ fontSize: '0.84rem', fontWeight: 800, color: flowState.activeCauseObj?.color || (flowState.isGatheringRcaContext ? '#B45309' : '#15803D'), marginTop: '3px' }}>
              {flowState.activeCauseObj ? flowState.activeCauseObj.labelVi : flowState.isGatheringRcaContext ? t('pipeline.branched.causeCard.gatheringDesc') : t('pipeline.branched.causeCard.stableDesc')}
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '8px', borderTop: '1px solid #F1F5F9', fontSize: '0.74rem', fontWeight: 800, color: '#7C3AED' }}>
            <span>{t('pipeline.branched.causeCard.clickExpand')}</span>
            <span style={{ padding: '2px 9px', borderRadius: '999px', backgroundColor: '#F5F3FF', border: '1px solid #DDD6FE' }}>+16</span>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* CỘT 05: RECOMMENDATION & POLICY ENGINE                       */}
      {/* ============================================================ */}
      <div style={{ position: 'absolute', left: `${PL_X}px`, top: `${PL_Y}px`, width: `${PL_W}px`, height: `${PL_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: `1.5px solid ${isUnrecoveredLoop ? '#DC2626' : flowState.isFlowActive && !isCalmAuditCooldown ? '#F59E0B' : '#CBD5E1'}`, boxShadow: isUnrecoveredLoop ? '0 10px 24px rgba(220, 38, 38, 0.2)' : flowState.isFlowActive && !isCalmAuditCooldown ? '0 10px 24px rgba(245, 158, 11, 0.18)' : '0 4px 14px rgba(15, 23, 42, 0.06)', display: 'flex', flexDirection: 'column', zIndex: 13 }}>
        <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: flowState.isFlowActive && !isCalmAuditCooldown ? '#7C3AED' : '#94A3B8', border: '2px solid #FFFFFF' }} />
        <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isUnrecoveredLoop ? '#DC2626' : flowState.isFlowActive && !isCalmAuditCooldown ? '#D97706' : '#94A3B8', border: '2px solid #FFFFFF' }} />

        <div
          data-testid="d2-agent-recommendation"
          data-inspector-trigger="true"
          role={onInspectAgent ? 'button' : undefined}
          tabIndex={onInspectAgent ? 0 : undefined}
          onMouseDown={(e) => e.stopPropagation()}
          onMouseEnter={(e) => {
            if (!onHoverAgent) return;
            e.stopPropagation();
            onHoverAgent(e, 'agent:recommendation');
          }}
          onMouseLeave={() => onLeaveAgent && onLeaveAgent('agent:recommendation')}
          onClick={(e) => {
            if (!onInspectAgent) return;
            e.stopPropagation();
            onInspectAgent(e, 'agent:recommendation');
          }}
          onKeyDown={(e) => {
            if (!onInspectAgent) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onInspectAgent(e, 'agent:recommendation');
            }
          }}
          style={{ padding: '11px 13px', backgroundColor: isUnrecoveredLoop ? '#FEF2F2' : isCalmAuditCooldown ? '#F8FAFC' : '#FFFBEB', borderBottom: `1px solid ${activeInspectorId === 'agent:recommendation' ? '#0891B2' : isUnrecoveredLoop ? '#FECACA' : isCalmAuditCooldown ? '#E2E8F0' : '#FDE68A'}`, borderTopLeftRadius: '12px', borderTopRightRadius: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: onInspectAgent ? 'pointer' : 'default' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
            <ShieldCheck size={15} color={isUnrecoveredLoop ? '#DC2626' : isCalmAuditCooldown ? '#64748B' : '#D97706'} />
            <span style={{ fontSize: '0.78rem', fontWeight: 800, color: isUnrecoveredLoop ? '#991B1B' : isCalmAuditCooldown ? '#334155' : '#92400E' }}>Recommendation & Policy</span>
          </div>
          <span style={{ fontSize: '0.62rem', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', backgroundColor: isUnrecoveredLoop ? '#FEE2E2' : isCalmAuditCooldown ? '#F1F5F9' : '#FEF3C7', color: isUnrecoveredLoop ? '#DC2626' : isCalmAuditCooldown ? '#475569' : '#B45309' }}>
            {flowState.effectivePolicyBranch || t('pipeline.branched.policy.waiting')}
          </span>
        </div>

        <div style={{ padding: '12px 13px', flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '8px' }}>
          <div style={{ padding: '8px 10px', borderRadius: '9px', backgroundColor: isUnrecoveredLoop ? '#FFF7ED' : '#F8FAFC', border: `1px solid ${isUnrecoveredLoop ? '#FED7AA' : '#E2E8F0'}` }}>
            <div style={{ fontSize: '0.62rem', fontWeight: 700, color: isUnrecoveredLoop ? '#C2410C' : '#64748B', textTransform: 'uppercase' }}>
              {isUnrecoveredLoop ? t('pipeline.branched.policy.escalateHeader') : t('pipeline.branched.policy.mapHeader')}
            </div>
            <div style={{ fontSize: '0.78rem', fontWeight: 800, color: '#0F172A', marginTop: '3px' }}>
              {flowState.effectiveDisplayActionObj ? `${flowState.effectiveDisplayActionObj.labelVi} (${flowState.effectiveDisplayActionObj.code})` : t('pipeline.branched.policy.normalMonitor')}
            </div>
            {isUnrecoveredLoop && flowState.activeActionObj && (
              <div style={{ fontSize: '0.62rem', color: '#64748B', marginTop: '3px' }}>{t('pipeline.branched.policy.prevTried', { code: flowState.activeActionObj.code })}</div>
            )}
            {!isUnrecoveredLoop && flowState.secondaryActionObj && (
              <div style={{ fontSize: '0.64rem', color: '#7C3AED', marginTop: '3px', fontWeight: 700 }}>{t('pipeline.branched.policy.backupPrefix', { code: flowState.secondaryActionObj.code })}</div>
            )}
          </div>

          <div style={{ fontSize: '0.69rem', color: '#334155', lineHeight: 1.45, flex: 1, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 5, WebkitBoxOrient: 'vertical' }}>
            {isUnrecoveredLoop
              ? t('pipeline.branched.policy.escalateReason', { code: flowState.effectiveDisplayActionObj?.code || 'NO_ACTION' })
              : flowState.policyReasonVi}
          </div>

          <div style={{ fontSize: '0.64rem', color: '#B45309', fontWeight: 700, display: 'flex', justifyContent: 'space-between', borderTop: '1px solid #F1F5F9', paddingTop: '7px' }}>
            <span>Cooldown {pipelineContext?.policyMeta?.cooldownSec || 60}s</span>
            <span>{t('pipeline.branched.policy.branchAction')}</span>
          </div>
        </div>
      </div>

      {/* ============================================================ */}
      {/* CỘT 06A: 10 HÀNH ĐỘNG (ACTION)                               */}
      {/* ============================================================ */}
      {isActionsExpanded ? (
        branchedActions.map((act, idx) => {
          const ActIcon = act.icon;
          const y = AC_START_Y + idx * (AC_ITEM_H + AC_ITEM_GAP);
          const isCurrentTarget = flowState.isFlowActive && flowState.effectiveDisplayActionObj?.code === act.code;
          const isInitialTriedFailed =
            flowState.isFlowActive &&
            isUnrecoveredLoop &&
            flowState.activeActionObj?.code === act.code &&
            flowState.effectiveDisplayActionObj?.code !== act.code;
          const isBackupPreview = !isUnrecoveredLoop && flowState.isFlowActive && flowState.secondaryActionObj?.code === act.code;

          return (
            <div key={act.code} data-testid={`d2-action-${act.code}`} title={`${act.labelVi} (${act.code}) — ${act.desc}`} style={{ position: 'absolute', left: `${AC_X}px`, top: `${y}px`, width: `${AC_W}px`, height: `${AC_ITEM_H}px`, backgroundColor: isCurrentTarget ? (isUnrecoveredLoop ? '#FFF7ED' : '#F0FDFA') : isInitialTriedFailed ? '#FEF2F2' : '#FFFFFF', borderRadius: '10px', border: `1.5px solid ${isCurrentTarget ? (isUnrecoveredLoop ? '#EA580C' : act.color) : isInitialTriedFailed ? '#FCA5A5' : isBackupPreview ? '#94A3B8' : '#E2E8F0'}`, boxShadow: isCurrentTarget ? `0 6px 14px ${(isUnrecoveredLoop ? '#EA580C' : act.color)}2E` : '0 1px 5px rgba(15, 23, 42, 0.04)', padding: '6px 12px', boxSizing: 'border-box', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', opacity: flowState.isFlowActive && !isCurrentTarget && !isInitialTriedFailed && !isBackupPreview ? 0.6 : 1, zIndex: isCurrentTarget ? 15 : 11, transition: 'all 0.16s ease' }}>
              <div style={{ position: 'absolute', left: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: isCurrentTarget ? (isUnrecoveredLoop ? '#EA580C' : act.color) : '#CBD5E1', border: '1.5px solid #FFFFFF' }} />
              <div style={{ position: 'absolute', right: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: isCurrentTarget ? (isUnrecoveredLoop ? '#EA580C' : act.color) : '#CBD5E1', border: '1.5px solid #FFFFFF' }} />

              <div style={{ display: 'flex', alignItems: 'center', gap: '9px', minWidth: 0 }}>
                <div style={{ width: '30px', height: '30px', borderRadius: '8px', backgroundColor: isCurrentTarget ? (isUnrecoveredLoop ? '#EA580C' : act.color) : '#F1F5F9', color: isCurrentTarget ? '#FFFFFF' : act.color, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <ActIcon size={15} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '0.76rem', fontWeight: isCurrentTarget ? 800 : 700, color: '#0F172A', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{act.index}. {act.labelVi}</div>
                  <div style={{ fontSize: '0.62rem', fontFamily: 'var(--font-mono)', color: '#64748B', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{act.code} {!act.aiSupported ? '• Catalog/Manual' : `• ${act.defaultBranch}`}</div>
                </div>
              </div>

              <span style={{ fontSize: '0.56rem', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', backgroundColor: isCurrentTarget ? (isUnrecoveredLoop ? '#EA580C' : act.color) : isInitialTriedFailed ? '#FEE2E2' : isBackupPreview ? '#E2E8F0' : '#F8FAFC', color: isCurrentTarget ? '#FFFFFF' : isInitialTriedFailed ? '#DC2626' : isBackupPreview ? '#334155' : '#64748B', flexShrink: 0 }}>
                {isCurrentTarget ? (isUnrecoveredLoop ? (act.code === 'NO_ACTION' ? t('pipeline.branched.actionCard.circuitBreak') : t('pipeline.branched.actionCard.escalate2')) : t('pipeline.branched.actionCard.selected')) : isInitialTriedFailed ? t('pipeline.branched.actionCard.level1Failed') : isBackupPreview ? t('pipeline.branched.actionCard.backup') : act.riskLevel}
              </span>
            </div>
          );
        })
      ) : (
        <div data-testid="d2-actions-compact" onMouseDown={(e) => e.stopPropagation()} onClick={onToggleActions} style={{ position: 'absolute', left: `${AC_X}px`, top: `${AC_COMPACT_Y}px`, width: `${AC_W}px`, height: `${AC_COMPACT_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: `1px solid ${flowState.isFlowActive && !isCalmAuditCooldown ? (isUnrecoveredLoop ? '#EA580C' : flowState.effectiveDisplayActionObj?.color || '#0F766E') : '#CBD5E1'}`, boxShadow: flowState.isFlowActive && !isCalmAuditCooldown ? '0 10px 26px rgba(15, 118, 110, 0.16)' : '0 4px 14px rgba(15, 23, 42, 0.06)', padding: '15px 17px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', cursor: 'pointer', zIndex: 13 }}>
          <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isCalmAuditCooldown ? '#94A3B8' : (flowState.effectiveDisplayActionObj?.color || '#0F766E'), border: '2px solid #FFFFFF' }} />
          <div style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isCalmAuditCooldown ? '#94A3B8' : (flowState.effectiveDisplayActionObj?.color || '#0F766E'), border: '2px solid #FFFFFF' }} />
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <span style={{ fontSize: '0.68rem', fontWeight: 800, color: '#0F766E', display: 'inline-flex', alignItems: 'center', gap: '5px' }}><Zap size={13} /> ACTION EXECUTOR</span>
              <span style={{ fontSize: '0.66rem', fontWeight: 800, padding: '2px 8px', borderRadius: '999px', backgroundColor: '#F0FDFA', color: '#0F766E' }}>{t('pipeline.branched.actionCard.compactCount')}</span>
            </div>
            <div style={{ fontSize: '0.94rem', fontWeight: 800, color: '#0F172A' }}>{t('pipeline.branched.actionCard.compactTitle')}</div>
            <div style={{ fontSize: '0.73rem', color: '#64748B', marginTop: '4px', lineHeight: 1.4 }}>{t('pipeline.branched.actionCard.compactDesc')}</div>
          </div>
          <div style={{ padding: '10px 12px', borderRadius: '10px', backgroundColor: isUnrecoveredLoop ? '#FFF7ED' : flowState.effectiveDisplayActionObj && !isCalmAuditCooldown ? '#F0FDFA' : '#F8FAFC', border: `1px solid ${isUnrecoveredLoop ? '#FED7AA' : flowState.effectiveDisplayActionObj && !isCalmAuditCooldown ? '#99F6E4' : '#E2E8F0'}` }}>
            <div style={{ fontSize: '0.64rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase' }}>{isUnrecoveredLoop ? t('pipeline.branched.actionCard.compactHeaderEsc') : t('pipeline.branched.actionCard.compactHeaderActive')}</div>
            <div style={{ fontSize: '0.84rem', fontWeight: 800, color: isUnrecoveredLoop ? '#EA580C' : isCalmAuditCooldown ? '#475569' : flowState.effectiveDisplayActionObj?.color || '#0F172A', marginTop: '3px' }}>
              {flowState.effectiveDisplayActionObj ? flowState.effectiveDisplayActionObj.labelVi : t('pipeline.branched.actionCard.compactIdle')}
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '8px', borderTop: '1px solid #F1F5F9', fontSize: '0.74rem', fontWeight: 800, color: '#0F766E' }}>
            <span>{t('pipeline.branched.actionCard.clickExpand')}</span>
            <span style={{ padding: '2px 9px', borderRadius: '999px', backgroundColor: '#F0FDFA', border: '1px solid #99F6E4' }}>+10</span>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* CỘT 06B: CỔNG ĐIỀU PHỐI AUTO / HITL / CIRCUIT BREAKER       */}
      {/* ============================================================ */}
      {policyGateCards.map((gate) => {
        const GateIcon = gate.icon;
        const isActiveGate = flowState.isFlowActive && flowState.effectivePolicyBranch === gate.code;
        const isVisualActiveGate = isActiveGate && !isCalmAuditCooldown;
        return (
          <div key={gate.code} data-testid={`d2-gate-${gate.code}`} style={{ position: 'absolute', left: `${GT_X}px`, top: `${gate.y}px`, width: `${GT_W}px`, height: `${GT_H}px`, backgroundColor: '#FFFFFF', borderRadius: '12px', border: `1.5px solid ${isVisualActiveGate ? gate.color : '#CBD5E1'}`, boxShadow: isVisualActiveGate ? `0 8px 20px ${gate.color}2B` : '0 3px 10px rgba(15, 23, 42, 0.05)', padding: '11px 13px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', opacity: flowState.isFlowActive && !isActiveGate ? 0.54 : 1, zIndex: 12 }}>
            <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isVisualActiveGate ? gate.color : '#94A3B8', border: '2px solid #FFFFFF' }} />
            {gate.code !== 'AUDIT' && (
              <div
                data-testid={`d2-gate-out-port-${gate.code}`}
                style={{ position: 'absolute', right: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: isVisualActiveGate ? gate.color : '#94A3B8', border: '2px solid #FFFFFF' }}
              />
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '0.76rem', fontWeight: 800, color: '#0F172A', display: 'inline-flex', alignItems: 'center', gap: '6px' }}><GateIcon size={15} color={isCalmAuditCooldown ? '#64748B' : gate.color} />{gate.labelVi}</span>
            </div>
            <div style={{ fontSize: '0.68rem', color: '#475569', lineHeight: 1.35 }}>
              {isActiveGate ? t('pipeline.branched.gate.dispatching', { action: flowState.effectiveDisplayActionObj?.labelVi || gate.shortVi }) : gate.code === 'AUTO' ? t('pipeline.branched.gate.autoIdle') : gate.code === 'HITL' ? t('pipeline.branched.gate.hitlIdle') : t('pipeline.branched.gate.auditIdle')}
            </div>
            <div style={{ fontSize: '0.63rem', fontWeight: 800, color: isActiveGate ? (isCalmAuditCooldown ? '#64748B' : gate.color) : '#64748B' }}>
              {isActiveGate ? t('pipeline.branched.gate.activeFlow') : t('pipeline.branched.gate.standby')}
            </div>
          </div>
        );
      })}

      {/* ============================================================ */}
      {/* CỘT 07: HẬU KIỂM 60S                                         */}
      {/* ============================================================ */}
      {(() => {
        const allSlaHealthyLive = verificationChecks.every((chk) => chk.ok);
        const isAuditHaltedLive =
          !isSimulating &&
          (isAuditActive ||
            isCircuitBreakerTripped ||
            (flowState.isFlowActive && flowState.effectiveDisplayActionObj?.code === 'NO_ACTION'));
        const isAuditHaltedCalm = isAuditHaltedLive && isCalmAuditCooldown;
        const verifyAccentColor = isUnrecoveredLoop
          ? '#DC2626'
          : isAuditHaltedCalm
            ? '#64748B'
            : isAuditHaltedLive
              ? '#E11D48'
              : flowState.isFlowActive
                ? '#0284C7'
                : '#94A3B8';
        const verifyBorderColor = isUnrecoveredLoop
          ? '#DC2626'
          : isAuditHaltedCalm
            ? '#CBD5E1'
            : isAuditHaltedLive
              ? '#E11D48'
              : flowState.isFlowActive
                ? '#0284C7'
                : '#CBD5E1';
        const verifyHeaderBg = isUnrecoveredLoop
          ? '#FEF2F2'
          : isAuditHaltedCalm
            ? '#F8FAFC'
            : isAuditHaltedLive
              ? '#FFF1F2'
              : '#F0F9FF';
        const verifyHeaderBorder = isUnrecoveredLoop
          ? '#FECACA'
          : isAuditHaltedCalm
            ? '#E2E8F0'
            : isAuditHaltedLive
              ? '#FECDD3'
              : '#BAE6FD';
        const verifyHeaderBadgeText = isUnrecoveredLoop
          ? t('pipeline.branched.verify.unrecoveredBadge')
          : isAuditHaltedLive
            ? t('pipeline.branched.verify.auditHaltedBadge', { count: recoveryStats?.totalActions ?? 0 })
            : isSimulating
              ? flowState.isFlowActive
                ? t('pipeline.branched.verify.recoveredBadge')
                : t('pipeline.branched.verify.triedBadge', { count: recoveryStats?.totalActions ?? 0 })
              : isVerifyingInProgress
                ? t('pipeline.branched.verify.verifyingBadge')
                : t('pipeline.branched.verify.tried24hBadge', { count: recoveryStats?.totalActions ?? 0 });
        const verifyFooterText = isUnrecoveredLoop
          ? t('pipeline.branched.verify.footerEscalate', { code: flowState.effectiveDisplayActionObj?.code || 'NO_ACTION' })
          : isAuditHaltedLive
            ? t('pipeline.branched.verify.footerAuditHalted')
            : !isSimulating && flowState.isFlowActive && !allSlaHealthyLive
              ? t('pipeline.branched.verify.footerUnmet')
              : lastResolvedIncident && !flowState.isFlowActive
                ? t('pipeline.branched.verify.footerLatestClosed')
                : t('pipeline.branched.verify.footerSlaOk');

        return (
          <div data-testid="d2-verify-card" style={{ position: 'absolute', left: `${VF_X}px`, top: `${VF_Y}px`, width: `${VF_W}px`, height: `${VF_H}px`, backgroundColor: '#FFFFFF', borderRadius: '14px', border: `1.5px solid ${verifyBorderColor}`, boxShadow: isUnrecoveredLoop ? '0 10px 24px rgba(220, 38, 38, 0.22)' : isAuditHaltedLive && !isAuditHaltedCalm ? '0 10px 24px rgba(225, 29, 72, 0.16)' : flowState.isFlowActive && !isAuditHaltedCalm ? '0 10px 24px rgba(2, 132, 199, 0.18)' : '0 4px 14px rgba(15, 23, 42, 0.06)', display: 'flex', flexDirection: 'column', zIndex: 13 }}>
            <div style={{ position: 'absolute', left: '-6px', top: '50%', transform: 'translateY(-50%)', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: verifyAccentColor, border: '2px solid #FFFFFF' }} />
            <div style={{ position: 'absolute', bottom: '-6px', left: '34%', transform: 'translateX(-50%)', width: '11px', height: '11px', borderRadius: '50%', backgroundColor: '#0284C7', border: '2px solid #FFFFFF' }} />
            <div style={{ position: 'absolute', bottom: '-6px', left: '68%', transform: 'translateX(-50%)', width: '11px', height: '11px', borderRadius: '50%', backgroundColor: '#DC2626', border: '2px solid #FFFFFF' }} />

            <div style={{ padding: '10px 13px', backgroundColor: verifyHeaderBg, borderBottom: `1px solid ${verifyHeaderBorder}`, borderTopLeftRadius: '12px', borderTopRightRadius: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '0.78rem', fontWeight: 800, color: isUnrecoveredLoop ? '#DC2626' : isAuditHaltedCalm ? '#334155' : isAuditHaltedLive ? '#BE123C' : '#0369A1', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <RefreshCw size={14} className={isVerifyingInProgress && !isSimulating ? 'animate-spin' : ''} /> {t('pipeline.branched.verify.title')}
              </span>
              <span data-testid="d2-verify-status-badge" style={{ fontSize: '0.58rem', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', backgroundColor: isUnrecoveredLoop ? '#FEE2E2' : isAuditHaltedCalm ? '#FEF3C7' : isAuditHaltedLive ? '#FFE4E6' : '#E0F2FE', color: isUnrecoveredLoop ? '#DC2626' : isAuditHaltedCalm ? '#B45309' : isAuditHaltedLive ? '#BE123C' : '#0369A1', whiteSpace: 'nowrap' }}>
                {verifyHeaderBadgeText}
              </span>
            </div>

            <div style={{ padding: '9px 12px', flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '6px' }}>
              <div style={{ fontSize: '0.63rem', fontWeight: 700, color: '#475569' }}>{t('pipeline.branched.verify.measure4Criteria')}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {verificationChecks.map((chk) => (
                  <div key={chk.label} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 8px', borderRadius: '7px', backgroundColor: !chk.ok ? '#FEF2F2' : '#F8FAFC', border: `1px solid ${!chk.ok ? '#FCA5A5' : '#E2E8F0'}`, fontSize: '0.62rem' }}>
                    <span style={{ fontWeight: 700, color: '#1E293B' }}>{chk.label}</span>
                    <span style={{ fontWeight: 800, fontFamily: 'var(--font-mono)', color: !chk.ok ? '#DC2626' : '#059669' }}>{!chk.ok ? `✕ ${chk.failText}` : `✓ ${chk.okText}`}</span>
                  </div>
                ))}
              </div>

              <div data-testid="d2-verify-live-stats" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 8px', borderRadius: '7px', backgroundColor: '#F8FAFC', border: '1px solid #E2E8F0', fontSize: '0.6rem' }}>
                <span style={{ fontWeight: 700, color: '#475569' }}>
                  {t('pipeline.branched.verify.statsLine', { total: recoveryStats?.totalActions ?? 0, succeeded: recoveryStats?.succeededCount ?? 0, failed: recoveryStats?.failedCount ?? 0 })}
                </span>
                <span style={{ fontWeight: 800, fontFamily: 'var(--font-mono)', color: recoveryStats?.successRate != null && recoveryStats.successRate < 50 ? '#DC2626' : '#059669' }}>
                  {recoveryStats?.successRate != null ? `${recoveryStats.successRate}%` : '—'}
                </span>
              </div>

              <div onMouseDown={(e) => e.stopPropagation()} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '5px', paddingTop: '2px' }}>
                <button type="button" data-testid="d2-verify-recovered-btn" onClick={() => onChangeVerifyOutcome('recovered')} style={{ padding: '5px 6px', borderRadius: '7px', border: `1px solid ${!isUnrecoveredLoop ? '#059669' : '#CBD5E1'}`, backgroundColor: !isUnrecoveredLoop ? '#ECFDF5' : '#FFFFFF', color: !isUnrecoveredLoop ? '#047857' : '#64748B', fontSize: '0.6rem', fontWeight: 800, cursor: 'pointer' }}>
                  {t('pipeline.branched.verify.recoveredBtn')}
                </button>
                <button type="button" data-testid="d2-verify-unrecovered-btn" onClick={() => onChangeVerifyOutcome('unrecovered')} style={{ padding: '5px 6px', borderRadius: '7px', border: `1px solid ${isUnrecoveredLoop ? '#DC2626' : '#CBD5E1'}`, backgroundColor: isUnrecoveredLoop ? '#FEF2F2' : '#FFFFFF', color: isUnrecoveredLoop ? '#DC2626' : '#64748B', fontSize: '0.6rem', fontWeight: 800, cursor: 'pointer' }}>
                  {t('pipeline.branched.verify.unrecoveredBtn')}
                </button>
              </div>

              <div style={{ fontSize: '0.6rem', color: isUnrecoveredLoop ? '#DC2626' : isAuditHaltedCalm ? '#475569' : isAuditHaltedLive ? '#BE123C' : '#0284C7', fontWeight: 700, borderTop: '1px solid #F1F5F9', paddingTop: '5px' }}>
                {verifyFooterText}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Nhãn chú thích 2 đường Vòng lặp Khép kín */}
      <div style={{ position: 'absolute', left: `${(serviceBottomX + verifyBottomResolveX) / 2 - 220}px`, top: `${FEEDBACK_RESOLVE_Y - 12}px`, transform: 'translateX(-50%)', zIndex: 8, pointerEvents: 'none' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '4px 13px', borderRadius: '999px', backgroundColor: 'rgba(255, 255, 255, 0.96)', border: '1px solid #BAE6FD', color: '#0369A1', fontSize: '0.66rem', fontWeight: 700, whiteSpace: 'nowrap', boxShadow: '0 2px 6px rgba(15, 23, 42, 0.05)' }}>
          <RefreshCw size={12} />
          {t('pipeline.branched.verify.loop1Label')}
        </span>
      </div>

      <div style={{ position: 'absolute', left: `${(rcaBottomX + verifyBottomEscalateX) / 2}px`, top: `${FEEDBACK_ESCALATE_Y - 12}px`, transform: 'translateX(-50%)', zIndex: 8, pointerEvents: 'none' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '4px 13px', borderRadius: '999px', backgroundColor: isUnrecoveredLoop ? '#FEF2F2' : 'rgba(255, 255, 255, 0.96)', border: `1px solid ${isUnrecoveredLoop ? '#FCA5A5' : '#FECACA'}`, color: '#DC2626', fontSize: '0.66rem', fontWeight: 800, whiteSpace: 'nowrap', boxShadow: '0 2px 6px rgba(15, 23, 42, 0.05)' }}>
          <RefreshCw size={12} />
          {isUnrecoveredLoop ? t('pipeline.branched.verify.loop2ActiveLabel', { code: flowState.effectiveDisplayActionObj?.code || 'NO_ACTION' }) : t('pipeline.branched.verify.loop2IdleLabel')}
        </span>
      </div>
    </div>
  );
};

export default React.memo(BranchedPipelineSection);
