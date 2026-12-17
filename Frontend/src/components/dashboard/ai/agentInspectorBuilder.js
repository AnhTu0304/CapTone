import i18n from '../../../i18n';
import {
  translateIncidentTitle,
  translateSeverity,
  ACTION_DISPLAY_NAMES_VI,
} from '../../../pages/Dashboard/Incidents/incidentUtils';

const METRICS_THRESHOLDS = [
  { key: 'cpu', label: 'CPU', threshold: 90, unit: '%', steep: 2.0, steady: 0.4, digits: 1 },
  { key: 'ram', label: 'RAM', threshold: 92, unit: '%', steep: 2.0, steady: 0.4, digits: 1 },
  { key: 'latency', label: 'Độ trễ (Latency)', labelEn: 'Latency', threshold: 650, unit: 'ms', steep: 30.0, steady: 5.0, digits: 0 },
  { key: 'request_rate', label: 'Lưu lượng (RPS)', labelEn: 'Traffic (RPS)', threshold: 900, unit: ' rps', steep: 30.0, steady: 5.0, digits: 1 },
  { key: 'http_5xx_rate', label: 'Lỗi HTTP 5xx', labelEn: 'HTTP 5xx', threshold: 5, unit: '%', steep: 1.0, steady: 0.2, digits: 2 },
];

const EXTRA_THRESHOLD_CHECKS = [
  { key: 'disk', label: 'Ổ đĩa (Disk)', labelEn: 'Disk', threshold: 92, unit: '%', digits: 1 },
];

const TREND_LABELS = {
  vi: {
    STEEP_UPWARD: 'Tăng nhanh',
    STEADY_INCREASE: 'Tăng đều',
    STEEP_DOWNWARD: 'Giảm nhanh',
    DECREASING: 'Đang giảm',
    STABLE: 'Ổn định',
  },
  en: {
    STEEP_UPWARD: 'Fast rising',
    STEADY_INCREASE: 'Steady rise',
    STEEP_DOWNWARD: 'Fast drop',
    DECREASING: 'Decreasing',
    STABLE: 'Stable',
  },
};

/**
 * Estimate ordinary least-squares (OLS) linear slope over a numeric series.
 * Mirrors AI_backend/app/agents/metrics_agent.py `_estimate_linear_slope`.
 */
export function estimateLinearSlope(values, { steepThreshold = 2.0, steadyThreshold = 0.4 } = {}) {
  const nums = Array.isArray(values)
    ? values.map((v) => Number(v)).filter((v) => Number.isFinite(v))
    : [];
  const lang = typeof i18n?.language === 'string' && i18n.language.toLowerCase().startsWith('en') ? 'en' : 'vi';

  if (nums.length < 2) {
    const val = nums[0] ?? 0;
    return {
      slope: 0,
      start: Number(val.toFixed(2)),
      end: Number(val.toFixed(2)),
      delta: 0,
      trend: 'STABLE',
      label_vi: TREND_LABELS[lang].STABLE,
    };
  }

  const n = nums.length;
  const meanX = (n - 1) / 2;
  const meanY = nums.reduce((acc, v) => acc + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = i - meanX;
    num += dx * (nums[i] - meanY);
    den += dx * dx;
  }
  const slope = den !== 0 ? num / den : 0;
  const start = nums[0];
  const end = nums[n - 1];
  const delta = end - start;

  let trend = 'STABLE';
  if (slope >= steepThreshold) trend = 'STEEP_UPWARD';
  else if (slope >= steadyThreshold) trend = 'STEADY_INCREASE';
  else if (slope <= -steepThreshold) trend = 'STEEP_DOWNWARD';
  else if (slope <= -steadyThreshold) trend = 'DECREASING';

  return {
    slope: Number(slope.toFixed(3)),
    start: Number(start.toFixed(2)),
    end: Number(end.toFixed(2)),
    delta: Number(delta.toFixed(2)),
    trend,
    label_vi: TREND_LABELS[lang][trend],
  };
}

function readMetricFromStep(step, key) {
  if (!step) return 0;
  if (key === 'http_5xx_rate') {
    return Number(step.http_5xx_rate ?? step.error_5xx ?? 0) || 0;
  }
  return Number(step[key] ?? 0) || 0;
}

function formatTrendLabel(slopeMeta, isEn) {
  const trendKey = slopeMeta?.trend || 'STABLE';
  if (!isEn && slopeMeta?.label_vi) return slopeMeta.label_vi;
  return TREND_LABELS[isEn ? 'en' : 'vi'][trendKey] || TREND_LABELS[isEn ? 'en' : 'vi'].STABLE;
}

function truncateText(text, maxLen = 110) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function buildMetricsInspector({
  selectedService,
  isAgentConnected,
  liveMetrics,
  effectiveTimesteps,
  agentOutputs,
  isEn,
}) {
  const mAgent = agentOutputs?.metrics_agent || null;
  const stepsCount = mAgent?.steps_count || effectiveTimesteps?.length || 12;
  const currentSource = mAgent?.current || {};

  const getCurrentVal = (key) => {
    if (currentSource[key] !== undefined && currentSource[key] !== null) {
      return Number(currentSource[key]) || 0;
    }
    return parseFloat(liveMetrics?.[key]?.latest) || 0;
  };

  const exceededItems = [];
  for (const cfg of [...METRICS_THRESHOLDS, ...EXTRA_THRESHOLD_CHECKS]) {
    const val = getCurrentVal(cfg.key);
    if (val >= cfg.threshold) {
      const label = isEn ? cfg.labelEn || cfg.label : cfg.label;
      exceededItems.push(`${label} ${val.toFixed(cfg.digits)}${cfg.unit} (≥${cfg.threshold}${cfg.unit})`);
    }
  }

  const slopeRows = METRICS_THRESHOLDS.map((cfg) => {
    const backendSlope = mAgent?.trend_slopes?.[cfg.key];
    const slopeMeta = backendSlope
      ? backendSlope
      : estimateLinearSlope(
          (effectiveTimesteps || []).map((step) => readMetricFromStep(step, cfg.key)),
          { steepThreshold: cfg.steep, steadyThreshold: cfg.steady }
        );
    const val = getCurrentVal(cfg.key);
    const isValHigh = val >= cfg.threshold;
    const isSteep = slopeMeta.trend === 'STEEP_UPWARD';
    const slopeSign = Number(slopeMeta.slope || 0) >= 0 ? `+${Number(slopeMeta.slope || 0).toFixed(2)}` : Number(slopeMeta.slope || 0).toFixed(2);
    const trendWord = formatTrendLabel(slopeMeta, isEn);

    return {
      label: isEn ? cfg.labelEn || cfg.label : cfg.label,
      value: `${val.toFixed(cfg.digits)}${cfg.unit} • ${trendWord}`,
      subValue: isEn
        ? `Slope ${slopeSign}/step (${Number(slopeMeta.start || 0).toFixed(cfg.digits)} → ${Number(slopeMeta.end || 0).toFixed(cfg.digits)})`
        : `Độ dốc ${slopeSign}/bước (${Number(slopeMeta.start || 0).toFixed(cfg.digits)} → ${Number(slopeMeta.end || 0).toFixed(cfg.digits)})`,
      highlight: isValHigh || isSteep,
      isRecovered: !isValHigh && slopeMeta.trend === 'STABLE',
    };
  });

  const hasFastRise = slopeRows.some((r) => /Tăng nhanh|Fast rising/i.test(r.value));
  const isAlert = !isAgentConnected || exceededItems.length > 0 || mAgent?.status === 'ABNORMAL' || hasFastRise;
  const statusText = !isAgentConnected
    ? isEn ? 'DISCONNECTED' : 'MẤT KẾT NỐI'
    : exceededItems.length > 0
      ? isEn ? `${exceededItems.length} THRESHOLD HIT` : `VƯỢT ${exceededItems.length} NGƯỠNG`
      : hasFastRise
        ? isEn ? 'FAST RISING LOAD' : 'TẢI TĂNG NHANH'
        : isEn ? 'WITHIN LIMITS' : 'TRONG NGƯỠNG AN TOÀN';

  const findings = Array.isArray(mAgent?.findings) ? mAgent.findings.slice(0, 2) : [];

  return {
    badge: 'AGENT 1 • METRICS AGENT',
    accent: isAlert ? '#DC2626' : '#2563EB',
    bg: isAlert ? '#FEF2F2' : '#EFF6FF',
    title: isEn
      ? `Metrics & Load Speed — ${selectedService}`
      : `Chỉ số & Tốc độ tải — ${selectedService}`,
    statusText,
    isAlert: exceededItems.length > 0 || mAgent?.status === 'ABNORMAL',
    summary: isEn
      ? `Checks whether ${selectedService} metrics cross danger thresholds and estimates trend speed across ${stepsCount} steps to see whether load is climbing fast or slowly.`
      : `Kiểm tra các chỉ số của "${selectedService}" có vượt ngưỡng nguy hiểm không, đồng thời ước lượng độ dốc tuyến tính qua ${stepsCount} bước để đo tốc độ tải đang tăng nhanh hay tăng chậm.`,
    rows: [
      {
        label: isEn ? 'Threshold Check' : 'Kiểm tra vượt ngưỡng',
        value: exceededItems.length > 0
          ? exceededItems.join(' • ')
          : isEn ? 'All 6 metrics are below danger thresholds' : 'Chưa có chỉ số nào vượt ngưỡng nguy hiểm',
        highlight: exceededItems.length > 0,
        isRecovered: exceededItems.length === 0 && isAgentConnected,
      },
      {
        isFullWidth: true,
        label: isEn
          ? `Trend Speed Estimation (${stepsCount} steps)`
          : `Ước lượng độ dốc tuyến tính (${stepsCount} bước gần nhất)`,
      },
      ...slopeRows,
      ...(findings.length > 0
        ? [
            {
              label: isEn ? 'Key Finding' : 'Ghi nhận từ Agent 1',
              value: truncateText(findings[0], 125),
              highlight: exceededItems.length > 0,
            },
          ]
        : []),
    ],
    nextStep: isEn
      ? 'Sends threshold violations and trend speeds to history lookup and root-cause analysis.'
      : 'Gửi các chỉ số vượt ngưỡng và tốc độ tăng/giảm sang bước tra cứu lịch sử & phân tích nguyên nhân.',
    actionLabel: isEn ? 'Open Incidents & RCA' : 'Mở Sự cố & RCA',
    actionPath: '/dashboard/incidents',
  };
}

function buildLogInspector({ selectedService, isAgentConnected, rcaAgents, agentOutputs, isEn }) {
  const lAgent = agentOutputs?.log_agent || null;
  const fallbackLogs = Array.isArray(rcaAgents?.logEvidenceItems) ? rcaAgents.logEvidenceItems : [];
  const sampleLogs = Array.isArray(lAgent?.sample_logs) && lAgent.sample_logs.length > 0
    ? lAgent.sample_logs
    : fallbackLogs;
  const detectedErrors = Array.isArray(lAgent?.detected_errors) ? lAgent.detected_errors : [];
  const totalScanned = Number(lAgent?.total_scanned || 0);
  const importantCount = lAgent
    ? Number(lAgent.important_count ?? sampleLogs.length)
    : fallbackLogs.length;

  const isAlert = !isAgentConnected || importantCount > 0 || detectedErrors.length > 0;
  const statusText = !isAgentConnected
    ? isEn ? 'DISCONNECTED' : 'MẤT KẾT NỐI'
    : importantCount > 0
      ? isEn ? `${importantCount} CRITICAL LOGS` : `${importantCount} CẢNH BÁO LỖI`
      : isEn ? 'NOISE FILTERED • CLEAN' : 'ĐÃ LỌC SẠCH NHIỄU';

  return {
    badge: 'AGENT 2 • LOG AGENT',
    accent: isAlert ? '#D97706' : '#059669',
    bg: isAlert ? '#FFFBEB' : '#ECFDF5',
    title: isEn
      ? `Log Filtering & Error Traces — ${selectedService}`
      : `Lọc Log & Tìm dấu vết lỗi — ${selectedService}`,
    statusText,
    isAlert: importantCount > 0 || !isAgentConnected,
    summary: isEn
      ? `Filters container logs of ${selectedService}, strips routine INFO noise, and keeps only severe alerts such as Error, Warning, Timeout, and OOMKilled.`
      : `Lọc log ứng dụng của "${selectedService}", loại bỏ các dòng INFO nhiễu và chỉ giữ lại cảnh báo nghiêm trọng như Error, Warning, Timeout hoặc OOMKilled để tìm dấu vết lỗi bên trong.`,
    rows: [
      {
        label: isEn ? 'Noise Filtering' : 'Kết quả lọc nhiễu',
        value: lAgent && totalScanned > 0
          ? isEn
            ? `Scanned ${totalScanned} lines → kept ${importantCount} critical alerts`
            : `Quét ${totalScanned} dòng → giữ lại ${importantCount} dòng lỗi nghiêm trọng`
          : importantCount > 0
            ? isEn
              ? `${importantCount} error trace(s) extracted from RCA evidence`
              : `Giữ lại ${importantCount} dấu vết lỗi từ bằng chứng RCA`
            : isEn
              ? 'No Error / Warning / OOMKilled entries detected'
              : 'Chưa phát hiện dòng Error / Warning / OOMKilled',
        highlight: importantCount > 0,
        isRecovered: importantCount === 0 && isAgentConnected,
      },
      {
        label: isEn ? 'Detected Patterns' : 'Loại lỗi nhận diện',
        value: detectedErrors.length > 0
          ? detectedErrors.join(', ')
          : importantCount > 0
            ? isEn ? 'Application / Dependency Error' : 'Lỗi ứng dụng / kết nối từ Log'
            : isEn ? 'Clean (routine logs filtered out)' : 'Sạch (đã bỏ qua các log INFO thông thường)',
        highlight: detectedErrors.length > 0,
      },
      ...(sampleLogs.length > 0
        ? [
            {
              isFullWidth: true,
              label: isEn ? 'Kept Critical Log Traces' : 'Dấu vết log nghiêm trọng giữ lại',
            },
            ...sampleLogs.slice(0, 4).map((line, idx) => ({
              label: `#${idx + 1}`,
              value: truncateText(line, 115),
              highlight: true,
            })),
          ]
        : []),
    ],
    nextStep: isEn
      ? 'Sends retained error traces to history lookup and root-cause analysis to match against metrics and K8s events.'
      : 'Gửi các dấu vết lỗi giữ lại sang bước tra cứu lịch sử & phân tích nguyên nhân để đối chiếu cùng Metrics và K8s.',
    actionLabel: isEn ? 'Open Incidents & RCA' : 'Mở Sự cố & RCA',
    actionPath: '/dashboard/incidents',
  };
}

function buildK8sInspector({
  selectedService,
  isAgentConnected,
  liveMetrics,
  podCount,
  rcaAgents,
  agentOutputs,
  isEn,
}) {
  const kAgent = agentOutputs?.k8s_event_agent || null;
  const fallbackEvents = Array.isArray(rcaAgents?.k8sEventEvidenceItems) ? rcaAgents.k8sEventEvidenceItems : [];
  const sampleEvents = Array.isArray(kAgent?.sample_events) && kAgent.sample_events.length > 0
    ? kAgent.sample_events
    : fallbackEvents;
  const findings = Array.isArray(kAgent?.findings) ? kAgent.findings : [];

  const podStatus = kAgent?.pod_status || (isAgentConnected ? 'Running' : 'Unknown');
  const restartCount = Number(kAgent?.restart_count ?? (parseFloat(liveMetrics?.pod_restart_count?.latest) || 0));
  const desiredRep = kAgent?.desired_replicas ?? podCount ?? 1;
  const availRep = kAgent?.available_replicas ?? (isAgentConnected ? desiredRep : 0);
  const deployVer = kAgent?.deployment_version;
  const prevVer = kAgent?.previous_version;
  const hasDeployChange = Boolean(deployVer && prevVer && deployVer !== prevVer);
  const hasK8sAnomaly = Boolean(
    !isAgentConnected ||
      podStatus !== 'Running' ||
      restartCount > 0 ||
      availRep < desiredRep ||
      kAgent?.exit_code_137_detected ||
      kAgent?.target_node_pressure ||
      sampleEvents.length > 0
  );

  const statusText = !isAgentConnected
    ? isEn ? 'DISCONNECTED' : 'MẤT KẾT NỐI'
    : hasK8sAnomaly
      ? isEn ? 'K8S ANOMALY FOUND' : 'CÓ BẤT THƯỜNG K8S'
      : isEn ? 'POD & NODE HEALTHY' : 'POD & NODE ỔN ĐỊNH';

  const nodeStatusParts = [];
  if (kAgent?.target_node) nodeStatusParts.push(kAgent.target_node);
  if (kAgent?.target_node_pressure) {
    nodeStatusParts.push(Array.isArray(kAgent.target_node_pressure) ? kAgent.target_node_pressure.join(', ') : String(kAgent.target_node_pressure));
  }
  if (kAgent?.exit_code_137_detected) nodeStatusParts.push('Exit Code 137 (OOM/SIGKILL)');
  const nodeHealthValue = nodeStatusParts.length > 0
    ? nodeStatusParts.join(' • ')
    : isEn ? 'Node healthy, no OOM/Disk/PID pressure' : 'Node đủ tài nguyên, không báo OOM hay áp lực đĩa';

  const eventsToDisplay = sampleEvents.length > 0 ? sampleEvents : findings;

  return {
    badge: 'AGENT 3 • K8S EVENT AGENT',
    accent: hasK8sAnomaly ? '#DC2626' : '#059669',
    bg: hasK8sAnomaly ? '#FEF2F2' : '#ECFDF5',
    title: isEn
      ? `Pod Health, Node & Deployments — ${selectedService}`
      : `Sức khỏe Pod, Node & Deploy — ${selectedService}`,
    statusText,
    isAlert: hasK8sAnomaly,
    summary: isEn
      ? `Inspects Pod and Node health for ${selectedService} and checks whether a Kubernetes warning event or a recent deployment rollout triggered the failure.`
      : `Kiểm tra sức khỏe các Pod, Node của "${selectedService}" và đối chiếu xem vừa có sự kiện lỗi hay đợt deploy phiên bản mới nào gây sự cố hay không.`,
    rows: [
      {
        label: isEn ? 'Pod & Replicas' : 'Trạng thái Pod / Replicas',
        value: `${podStatus} • ${availRep}/${desiredRep} Pod • Restart: ${restartCount}`,
        highlight: podStatus !== 'Running' || restartCount > 0 || availRep < desiredRep,
        isRecovered: podStatus === 'Running' && restartCount === 0 && availRep >= desiredRep && isAgentConnected,
      },
      {
        label: isEn ? 'Recent Deploy / Version' : 'Đợt Deploy / Phiên bản',
        value: deployVer
          ? prevVer && hasDeployChange
            ? `${prevVer} → ${deployVer}`
            : String(deployVer)
          : isEn ? 'No recent version rollout detected' : 'Chưa ghi nhận thay đổi phiên bản mới',
        highlight: hasDeployChange,
      },
      {
        label: isEn ? 'Node Health & OOM' : 'Sức khỏe Node & OOM',
        value: nodeHealthValue,
        highlight: Boolean(kAgent?.target_node_pressure || kAgent?.exit_code_137_detected),
        isRecovered: !kAgent?.target_node_pressure && !kAgent?.exit_code_137_detected && isAgentConnected,
      },
      ...(eventsToDisplay.length > 0
        ? [
            {
              isFullWidth: true,
              label: isEn ? 'K8s Events & Findings' : 'Sự kiện K8s ghi nhận',
            },
            ...eventsToDisplay.slice(0, 4).map((ev, idx) => ({
              label: `#${idx + 1}`,
              value: truncateText(ev, 115),
              highlight: !/normal|scheduled successfully|pulling/i.test(String(ev)),
            })),
          ]
        : []),
    ],
    nextStep: isEn
      ? 'Sends Pod/Node health and deploy rollout context for historical comparison and root-cause correlation.'
      : 'Chuyển tình trạng Pod, Node và lịch sử deploy sang bước đối chiếu lịch sử & khoanh vùng nguyên nhân.',
    actionLabel: isEn ? 'Open Incidents & RCA' : 'Mở Sự cố & RCA',
    actionPath: '/dashboard/incidents',
  };
}

function buildHistoryInspector({
  selectedService,
  pipelineContext,
  rcaAgents,
  agentOutputs,
  localizedIncidentTitle,
  translateActionToVi,
  isEn,
}) {
  const hAgent = agentOutputs?.history_agent || null;
  const matchedCases = Array.isArray(hAgent?.matched_cases) ? hAgent.matched_cases : [];
  const similarIds = Array.isArray(hAgent?.similar_incident_ids) && hAgent.similar_incident_ids.length > 0
    ? hAgent.similar_incident_ids
    : Array.isArray(rcaAgents?.similarIncidentIds)
      ? rcaAgents.similarIncidentIds
      : [];
  const recentIncidents = Array.isArray(rcaAgents?.recentServiceIncidents) ? rcaAgents.recentServiceIncidents : [];
  const totalServiceInc = pipelineContext?.totalServiceIncidentsCount ?? rcaAgents?.serviceIncidentCount ?? recentIncidents.length;
  const candidateCount = hAgent?.candidate_count ?? totalServiceInc;
  const matchedCount = hAgent ? Number(hAgent.matched_count || matchedCases.length) : similarIds.length;

  const caseRows = [];
  if (matchedCases.length > 0) {
    matchedCases.slice(0, 4).forEach((c) => {
      const causeText = c.root_cause ? localizedIncidentTitle(c.root_cause) : isEn ? 'Recorded incident' : 'Sự cố quá khứ';
      const actionText = c.executed_action ? translateActionToVi(c.executed_action) : '—';
      caseRows.push({
        label: c.incident_id || c.service_id || 'INC',
        value: truncateText(causeText, 85),
        subValue: `${actionText}${c.action_result ? ` • ${c.action_result}` : ''}`,
      });
    });
  } else if (similarIds.length > 0) {
    similarIds.slice(0, 4).forEach((incId) => {
      const found = recentIncidents.find((r) => (r.incident_id || r.id) === incId);
      const causeText = found
        ? localizedIncidentTitle(found.root_cause || found.title)
        : isEn ? 'Matched historical incident' : 'Ca sự cố tương đồng trong hồ sơ';
      caseRows.push({
        label: incId,
        value: truncateText(causeText, 85),
        subValue: found?.recommended_action ? translateActionToVi(found.recommended_action) : undefined,
      });
    });
  } else if (recentIncidents.length > 0) {
    recentIncidents.slice(0, 3).forEach((inc) => {
      caseRows.push({
        label: inc.incident_id || 'INC',
        value: truncateText(localizedIncidentTitle(inc.root_cause || inc.title), 85),
        subValue: inc.status ? `${inc.status}${inc.recommended_action ? ` • ${translateActionToVi(inc.recommended_action)}` : ''}` : undefined,
      });
    });
  }

  return {
    badge: 'AGENT 4 • HISTORY AGENT',
    accent: '#7C3AED',
    bg: '#F5F3FF',
    title: isEn
      ? `Historical Case Lookup (Max 10) — ${selectedService}`
      : `Đối chiếu Hồ sơ Lịch sử (Tối đa 10 ca) — ${selectedService}`,
    statusText: matchedCount > 0
      ? isEn ? `${matchedCount}/10 MATCHED` : `${matchedCount}/10 CA TƯƠNG ĐỒNG`
      : isEn ? `${totalServiceInc} SERVICE RECORDS` : `${totalServiceInc} HỒ SƠ DỊCH VỤ`,
    isAlert: false,
    summary: isEn
      ? `Collects signals from Agents 1–3, compares them against past incidents, and filters up to 10 closest cases as reference context.`
      : `Gom kết quả từ 3 Agent (Metrics, Log, K8s) đi đối chiếu với hồ sơ sự cố quá khứ, lọc ra tối đa 10 ca tương đồng nhất làm ngữ cảnh tham khảo.`,
    rows: [
      {
        label: isEn ? 'Reference Filter' : 'Kết quả lọc tối đa 10 ca',
        value: isEn
          ? `Kept ${matchedCount} / max 10 similar cases (from ${candidateCount} records)`
          : `Đang giữ ${matchedCount} / tối đa 10 ca tương đồng (từ ${candidateCount} hồ sơ)`,
        isRecovered: true,
      },
      ...(caseRows.length > 0
        ? [
            {
              isFullWidth: true,
              label: similarIds.length > 0 || matchedCases.length > 0
                ? isEn ? 'Top Similar Past Incidents' : 'Các ca tương đồng nổi bật'
                : isEn ? `Recent Incidents (${selectedService})` : `Hồ sơ gần đây của ${selectedService}`,
            },
            ...caseRows,
          ]
        : [
            {
              label: isEn ? 'Reference Cases' : 'Hồ sơ tham khảo',
              value: isEn
                ? 'No similar past incident found yet — treating as a fresh pattern'
                : 'Chưa có ca sự cố tương đồng trước đó — phân tích trực tiếp từ dữ liệu hiện tại',
            },
          ]),
    ],
    nextStep: isEn
      ? 'Supplies up to 10 closest reference incidents so root-cause diagnosis avoids previously failed fixes.'
      : 'Cung cấp tối đa 10 ca tham khảo giúp bước chẩn đoán nguyên nhân kết luận chính xác hơn và tránh lặp lại cách xử lý từng thất bại.',
    actionLabel: isEn ? 'Open Incidents & History' : 'Xem Lịch sử Sự cố',
    actionPath: '/dashboard/incidents',
  };
}

function buildRcaAgentInspector({
  selectedService,
  latestIncident,
  lastResolvedIncident,
  openServiceIncidentsCount,
  isBenignDbCacheState,
  isRcaActive,
  rcaAgents,
  agentOutputs,
  localizedIncidentTitle,
  localizedSeverity,
  isEn,
}) {
  const rAgent = agentOutputs?.rca_agent || null;
  const ar = rcaAgents?.analysisResult || null;
  const supportedCausesCount = rAgent?.supported_causes_count || 16;

  const rawConf = rAgent?.confidence ?? rcaAgents?.rcaConfidencePct ?? null;
  const confPct = rawConf !== null && rawConf !== undefined && Number.isFinite(Number(rawConf))
    ? Math.round(Number(rawConf) <= 1 ? Number(rawConf) * 100 : Number(rawConf))
    : null;
  const evStatus = rAgent?.evidence_status || rcaAgents?.evidenceStatus || ar?.evidence_status || null;
  const evStatusText = evStatus === 'INSUFFICIENT_EVIDENCE'
    ? isEn ? 'Insufficient evidence' : 'Chưa đủ bằng chứng'
    : evStatus === 'CONFIRMED' || evStatus === 'SUFFICIENT_EVIDENCE'
      ? isEn ? 'Confirmed evidence' : 'Đủ bằng chứng xác nhận'
      : null;

  const hasActiveCause = Boolean(rAgent || (latestIncident && openServiceIncidentsCount > 0));
  const causeLabel = rAgent?.cause_label_vi && !isEn
    ? rAgent.cause_label_vi
    : rAgent?.cause
      ? localizedIncidentTitle(rAgent.cause)
      : latestIncident
        ? localizedIncidentTitle(latestIncident.cause || latestIncident.root_cause || latestIncident.title)
        : lastResolvedIncident
          ? isEn
            ? `Stable (Last: ${localizedIncidentTitle(lastResolvedIncident.cause || lastResolvedIncident.root_cause || lastResolvedIncident.title)})`
            : `Hệ thống ổn định (Ca gần nhất đã xong: ${localizedIncidentTitle(lastResolvedIncident.cause || lastResolvedIncident.root_cause || lastResolvedIncident.title)})`
          : isEn
            ? 'No active incident — service is healthy'
            : 'Chưa phát hiện nguyên nhân lỗi — dịch vụ ổn định';

  const severity = rAgent?.severity || latestIncident?.severity;
  const evidenceList = Array.isArray(rAgent?.evidence_for) && rAgent.evidence_for.length > 0
    ? rAgent.evidence_for
    : Array.isArray(ar?.evidence_for) && ar.evidence_for.length > 0
      ? ar.evidence_for
      : Array.isArray(ar?.evidence)
        ? ar.evidence
        : [];
  const explanationText = rAgent?.explanation || ar?.explanation || null;

  const statusText = openServiceIncidentsCount > 0
    ? `${severity ? localizedSeverity(severity) : isEn ? 'DIAGNOSED' : 'ĐÃ KẾT LUẬN'}`
    : isBenignDbCacheState
      ? isEn ? 'DB CACHE NORMAL' : 'CACHE DB BÌNH THƯỜNG'
      : isRcaActive
        ? isEn ? 'SYNTHESIZING 16 CAUSES' : 'ĐANG CHẨN ĐOÁN'
        : isEn ? 'READY (16 CAUSES)' : 'SẴN SÀNG (16 NGUYÊN NHÂN)';

  return {
    badge: isEn ? `AGENT 5 • RCA (${supportedCausesCount} CAUSES)` : `AGENT 5 • CHẨN ĐOÁN NGUYÊN NHÂN (${supportedCausesCount} LOẠI)`,
    accent: openServiceIncidentsCount > 0 ? '#DC2626' : '#7C3AED',
    bg: openServiceIncidentsCount > 0 ? '#FEF2F2' : '#F5F3FF',
    title: isEn
      ? `Root Cause Analysis — ${selectedService}`
      : `Phân tích Nguyên nhân gốc — ${selectedService}`,
    statusText,
    isAlert: openServiceIncidentsCount > 0,
    summary: isEn
      ? `Synthesizes all evidence from Agents 1–4 to pinpoint the exact cause across ${supportedCausesCount} fault classes (Traffic Overload, Internal 5xx Service Error, External/DB Dependency Failure, Memory OOM, Disk Full, etc.) and scores severity.`
      : `Tổng hợp toàn bộ bằng chứng từ 4 Agent trước đó để xác định nguyên nhân cụ thể trong ${supportedCausesCount} loại lỗi (như Quá tải lưu lượng, Lỗi dịch vụ 5xx nội bộ, Mất kết nối Database/dịch vụ thanh toán ngoài, Tràn RAM, Đầy ổ đĩa...) và chấm mức độ nghiêm trọng.`,
    rows: [
      {
        label: isEn ? 'Identified Root Cause' : 'Nguyên nhân kết luận',
        value: causeLabel,
        subValue: rAgent?.cause_code ? rAgent.cause_code : undefined,
        highlight: hasActiveCause && openServiceIncidentsCount > 0,
        isRecovered: !openServiceIncidentsCount,
      },
      {
        label: isEn ? 'Severity & Confidence' : 'Mức độ & Độ tin cậy',
        value: `${severity ? localizedSeverity(severity) : isEn ? 'LOW / STABLE' : 'ỔN ĐỊNH'}${confPct !== null ? ` • ${confPct}%` : ''}`,
        subValue: evStatusText || undefined,
        highlight: severity === 'CRITICAL' || severity === 'HIGH',
      },
      {
        label: isEn ? 'Diagnostic Catalog' : 'Phạm vi nhận diện',
        value: isEn
          ? `${supportedCausesCount} root-cause classes (Traffic, App 5xx, DB/External dependency, OOM, Deploy...)`
          : `${supportedCausesCount} nguyên nhân (Quá tải, Lỗi nội bộ 5xx, Mất kết nối DB/API ngoài, Tràn RAM, Lỗi Deploy...)`,
      },
      ...(evidenceList.length > 0
        ? [
            {
              isFullWidth: true,
              label: isEn ? 'Supporting Evidence (from Agents 1–4)' : 'Bằng chứng tổng hợp từ 4 Agent',
            },
            ...evidenceList.slice(0, 3).map((ev, idx) => ({
              label: `#${idx + 1}`,
              value: truncateText(ev, 115),
            })),
          ]
        : []),
      ...(explanationText
        ? [
            {
              label: isEn ? 'Summary Verdict' : 'Diễn giải ngắn gọn',
              value: truncateText(explanationText, 130),
            },
          ]
        : []),
    ],
    nextStep: isEn
      ? 'Sends the diagnosed root cause and severity score to Agent 6 to pick the optimal recovery action.'
      : 'Chuyển kết quả chẩn đoán và mức độ sang Agent 6 để chọn hành động tự phục hồi tối ưu.',
    actionLabel: isEn ? 'Open Incidents & RCA' : 'Mở Quản lý Sự cố & RCA',
    actionPath: '/dashboard/incidents',
  };
}

function buildRecommendationAgentInspector({
  selectedService,
  latestRecommendation,
  openServiceIncidentsCount,
  isCircuitBreakerTripped,
  agentOutputs,
  translateActionToVi,
  localizedSeverity,
  isEn,
}) {
  const recAgent = agentOutputs?.recommendation_agent || null;
  const recParams = latestRecommendation?.action_parameters || {};
  const supportedActionsCount = recAgent?.supported_actions_count || 10;
  const aiSelectableCount = recAgent?.ai_selectable_actions_count || 9;

  const rawAction = recAgent?.action
    || latestRecommendation?.action
    || latestRecommendation?.action_code
    || latestRecommendation?.recommendation
    || '';
  const actionLabel = rawAction
    ? translateActionToVi(rawAction, latestRecommendation)
    : isEn ? 'NO_ACTION (Healthy monitoring)' : 'Không cần can thiệp (Hệ thống đang ổn định)';

  const priority = recAgent?.priority || latestRecommendation?.priority || null;
  const targetType = recAgent?.target_type || latestRecommendation?.target_type || 'DEPLOYMENT';
  const targetName = recAgent?.target_name || latestRecommendation?.target_name || selectedService;
  const targetNode = recAgent?.target_node || latestRecommendation?.target_node || null;
  const targetReplicas = recAgent?.target_replicas ?? recParams?.target_replicas ?? null;
  const circuitBreaker = Boolean(recAgent?.circuit_breaker_tripped || isCircuitBreakerTripped);
  const manualPlaybook = Array.isArray(recAgent?.manual_playbook) && recAgent.manual_playbook.length > 0
    ? recAgent.manual_playbook
    : Array.isArray(recParams?.manual_playbook)
      ? recParams.manual_playbook
      : [];
  const reasonText = recAgent?.reason
    || latestRecommendation?.reason
    || (openServiceIncidentsCount > 0
      ? isEn ? 'Pending complete safety verification before remediation.' : 'Đang đánh giá an toàn trước khi quyết định hành động.'
      : isEn ? 'No active anomaly — maintaining continuous observation.' : 'Dịch vụ đang ổn định, tiếp tục giám sát an toàn.');

  const statusText = circuitBreaker
    ? isEn ? 'CIRCUIT BREAKER' : 'ĐÃ NGẮT MẠCH AN TOÀN'
    : rawAction && rawAction !== 'NO_ACTION' && openServiceIncidentsCount > 0
      ? isEn ? `PRIORITY ${priority || 'HIGH'}` : `ƯU TIÊN ${priority ? localizedSeverity(priority) : 'CAO'}`
      : isEn ? `READY (${supportedActionsCount} ACTIONS)` : `SẴN SÀNG (${supportedActionsCount} ACTION)`;

  const targetSummary = [
    `${targetType}: ${targetName}`,
    targetReplicas ? `${targetReplicas} replicas` : null,
    targetNode ? `Node: ${targetNode}` : null,
  ].filter(Boolean).join(' • ');

  return {
    badge: isEn ? `AGENT 6 • RECOMMENDATION (${supportedActionsCount} ACTIONS)` : `AGENT 6 • ĐỀ XUẤT HÀNH ĐỘNG (${supportedActionsCount} ACTION)`,
    accent: circuitBreaker ? '#DC2626' : '#0891B2',
    bg: circuitBreaker ? '#FEF2F2' : '#ECFEFF',
    title: isEn
      ? `Recovery Action & SRE Playbook — ${selectedService}`
      : `Đề xuất Hành động & Hướng dẫn SRE — ${selectedService}`,
    statusText,
    isAlert: circuitBreaker || (Boolean(rawAction && rawAction !== 'NO_ACTION') && openServiceIncidentsCount > 0),
    summary: isEn
      ? `Selects the best self-healing action from ${supportedActionsCount} supported actions (${aiSelectableCount} AI-selectable such as Scale Pod, Restart Pod, Block Attacking IP, Rollback Deployment) and generates a 3-step manual SRE playbook.`
      : `Dựa trên kết luận từ Agent 5 để chọn Action tự phục hồi tối ưu trong ${supportedActionsCount} hành động (${aiSelectableCount} Action AI tự chọn như Tăng/Giảm Pod, Restart Pod, Chặn IP tấn công mạng, Rollback...) và xuất kèm hướng dẫn 3 bước cho kỹ sư SRE.`,
    rows: [
      {
        label: isEn ? 'Selected Action' : 'Action đề xuất',
        value: actionLabel,
        subValue: rawAction ? `${rawAction}${circuitBreaker ? ' (Circuit Breaker)' : ''}` : undefined,
        highlight: Boolean(rawAction && rawAction !== 'NO_ACTION' && openServiceIncidentsCount > 0) || circuitBreaker,
        isRecovered: !rawAction || rawAction === 'NO_ACTION',
      },
      {
        label: isEn ? 'Target Workload' : 'Đối tượng áp dụng',
        value: targetSummary,
      },
      {
        label: isEn ? 'Action Scope' : 'Kho hành động hỗ trợ',
        value: isEn
          ? `${supportedActionsCount} actions (Scale, Restart Pod, IP Block, Rollback, Cordon Node...)`
          : `${supportedActionsCount} Action (Scale Pod, Restart Pod, Chặn IP tấn công, Rollback...)`,
      },
      {
        label: isEn ? 'Decision Reason' : 'Lý do chọn',
        value: truncateText(reasonText, 130),
      },
      {
        isFullWidth: true,
        label: isEn ? 'Manual SRE Playbook (3 Steps)' : 'Hướng dẫn xử lý thủ công cho kỹ sư SRE',
      },
      ...(manualPlaybook.length > 0
        ? manualPlaybook.slice(0, 3).map((step, idx) => ({
            label: isEn ? `Step ${idx + 1}` : `Bước ${idx + 1}`,
            value: truncateText(step, 125),
          }))
        : [
            {
              label: 'SRE Playbook',
              value: isEn
                ? 'Automatically generates a 3-step kubectl recovery checklist when remediation is triggered'
                : 'Tự động xuất 3 bước lệnh kiểm tra & xử lý thủ công (kubectl) khi phát sinh sự cố',
              isRecovered: true,
            },
          ]),
    ],
    nextStep: isEn
      ? 'Sends the selected Action into Policy Engine (Stage 05) to decide AUTO execution, HITL approval, or Audit-only.'
      : 'Chuyển Action sang Policy Engine (Cột 05) để kiểm tra quyền tự động chạy (AUTO), chờ duyệt (HITL) hay chỉ ghi nhận.',
    actionLabel: isEn ? 'Open Remediation History' : 'Mở Lịch sử Tự phục hồi',
    actionPath: '/dashboard/healing-history',
  };
}

/**
 * Build interactive popup content for any of the 6 Multi-Agent RCA agents.
 */
export function buildAgentInspectorContent(agentKey, ctx = {}) {
  const normalizedKey = String(agentKey || '').replace(/^agent:/, '');
  const isEn = typeof i18n?.language === 'string' && i18n.language.toLowerCase().startsWith('en');
  const rcaAgents = ctx.pipelineContext?.rcaAgentsSummary || null;
  const agentOutputs = rcaAgents?.agentOutputs || null;

  const localizedIncidentTitle = ctx.localizedIncidentTitle
    || ((text) => (isEn ? String(text || '') : translateIncidentTitle(text)));
  const localizedSeverity = ctx.localizedSeverity
    || ((sev) => (isEn ? String(sev || '') : translateSeverity(sev)));
  const translateActionToVi = ctx.translateActionToVi || ((rawAction) => {
    if (!rawAction) return '';
    const norm = String(rawAction).trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (!isEn && ACTION_DISPLAY_NAMES_VI[norm]) return ACTION_DISPLAY_NAMES_VI[norm];
    const fromI18n = i18n.t(`dashboard:pipeline.actions.${norm}`, { defaultValue: '' });
    return fromI18n || String(rawAction);
  });

  const baseCtx = {
    ...ctx,
    localizedIncidentTitle,
    localizedSeverity,
    translateActionToVi,
    rcaAgents,
    agentOutputs,
    isEn,
  };

  if (normalizedKey === 'metrics') return buildMetricsInspector(baseCtx);
  if (normalizedKey === 'log') return buildLogInspector(baseCtx);
  if (normalizedKey === 'k8s_event') return buildK8sInspector(baseCtx);
  if (normalizedKey === 'history') return buildHistoryInspector(baseCtx);
  if (normalizedKey === 'rca') return buildRcaAgentInspector(baseCtx);
  if (normalizedKey === 'recommendation') return buildRecommendationAgentInspector(baseCtx);
  return null;
}
