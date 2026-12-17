import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import AIPipelineFlowCanvas from './AIPipelineFlowCanvas';
import { estimateLinearSlope } from './agentInspectorBuilder';

let mockObservedWidth = 1440;
let mockObservedHeight = 900;

beforeAll(() => {
  global.ResizeObserver = class ResizeObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe() {
      this.cb([{ contentRect: { width: mockObservedWidth, height: mockObservedHeight } }]);
    }
    disconnect() {}
  };
});

beforeEach(() => {
  mockObservedWidth = 1440;
  mockObservedHeight = 900;
});

function buildSamplePipelineProps() {
  const timesteps = Array.from({ length: 12 }, (_, idx) => ({
    stepLabel: `T${idx + 1}`,
    cpu: 40 + idx * 5,
    ram: 58 + idx * 1,
    disk: 32,
    latency: 140 + idx * 50,
    request_rate: 320 + idx * 55,
    http_5xx_rate: 0.4 + idx * 0.6,
    error_5xx: 0.4 + idx * 0.6,
    pod_restart_count: idx >= 9 ? 2 : 0,
    replica_count: 2,
  }));

  const agentOutputs = {
    metrics_agent: {
      status: 'ABNORMAL',
      steps_count: 12,
      current: {
        cpu: 95.0,
        ram: 69.0,
        disk: 32.0,
        latency: 690.0,
        request_rate: 925.0,
        http_5xx_rate: 7.0,
      },
      trend_slopes: {
        cpu: { slope: 5.0, start: 40.0, end: 95.0, delta: 55.0, trend: 'STEEP_UPWARD', label_vi: 'Tăng nhanh' },
        ram: { slope: 1.0, start: 58.0, end: 69.0, delta: 11.0, trend: 'STEADY_INCREASE', label_vi: 'Tăng đều' },
        latency: { slope: 50.0, start: 140.0, end: 690.0, delta: 550.0, trend: 'STEEP_UPWARD', label_vi: 'Tăng nhanh' },
        request_rate: { slope: 55.0, start: 320.0, end: 925.0, delta: 605.0, trend: 'STEEP_UPWARD', label_vi: 'Tăng nhanh' },
        http_5xx_rate: { slope: 0.6, start: 0.4, end: 7.0, delta: 6.6, trend: 'STEADY_INCREASE', label_vi: 'Tăng đều' },
      },
      findings: ['CPU tăng nhanh đột biến (+5.00/bước)'],
    },
    log_agent: {
      total_scanned: 120,
      important_count: 3,
      detected_errors: ['upstream timeout', 'http 5xx'],
      sample_logs: [
        'ERROR Upstream DB connection timeout after 2000ms',
        'WARN Retry budget nearly exhausted for payment-gateway',
      ],
    },
    k8s_event_agent: {
      workload_name: 'checkout-api',
      pod_status: 'Running',
      restart_count: 2,
      desired_replicas: 2,
      available_replicas: 1,
      deployment_version: 'v2.4.1',
      previous_version: 'v2.4.0',
      target_node: 'worker-node-02',
      target_node_pressure: null,
      exit_code_137_detected: false,
      sample_events: ['Warning BackOff: Back-off restarting failed container'],
    },
    history_agent: {
      candidate_count: 25,
      matched_count: 2,
      similar_incident_ids: ['INC-901', 'INC-877'],
      matched_cases: [
        {
          incident_id: 'INC-901',
          service_id: 'checkout-api',
          root_cause: 'Traffic overload',
          executed_action: 'SCALE_REPLICAS',
          action_result: 'SUCCESS',
        },
        {
          incident_id: 'INC-877',
          service_id: 'checkout-api',
          root_cause: 'Bad deployment rollout',
          executed_action: 'ROLLBACK_DEPLOYMENT',
          action_result: 'SUCCESS',
        },
      ],
    },
    rca_agent: {
      supported_causes_count: 16,
      cause: 'Traffic overload',
      cause_code: 'traffic_overload',
      cause_label_vi: 'Quá tải lưu lượng truy cập (Traffic Surge)',
      severity: 'CRITICAL',
      confidence: 0.91,
      evidence_status: 'CONFIRMED',
      evidence_for: ['RPS slope +55.0/step', 'Latency climbed from 140ms to 690ms'],
      explanation: 'Traffic surged linearly alongside CPU saturation after v2.4.1 rollout.',
    },
    recommendation_agent: {
      supported_actions_count: 10,
      ai_selectable_actions_count: 9,
      action: 'SCALE_REPLICAS',
      priority: 'CRITICAL',
      target_type: 'DEPLOYMENT',
      target_name: 'checkout-api',
      target_replicas: 4,
      circuit_breaker_tripped: false,
      reason: 'Traffic overload confirmed; scaling replicas from 2 to 4.',
      manual_playbook: [
        'kubectl get pods -l app=checkout-api',
        'kubectl scale deployment/checkout-api --replicas=4',
        'kubectl rollout status deployment/checkout-api',
      ],
    },
  };

  return {
    selectedService: 'checkout-api',
    isAgentConnected: true,
    isFullScreen: true,
    showExtendedPipeline: true,
    defaultViewMode: 'gru',
    podCount: 2,
    timesteps,
    liveMetrics: {
      cpu: { latest: '95.0' },
      ram: { latest: '69.0' },
      disk: { latest: '32.0' },
      latency: { latest: '690' },
      request_rate: { latest: '925.0' },
      http_5xx_rate: { latest: '7.00' },
      pod_restart_count: { latest: '2' },
    },
    pipelineContext: {
      openServiceIncidentsCount: 1,
      totalServiceIncidentsCount: 25,
      latestIncident: {
        incident_id: 'INC-LIVE-1',
        title: 'Traffic overload on checkout-api',
        root_cause: 'Traffic overload',
        severity: 'CRITICAL',
      },
      latestRecommendation: {
        action: 'SCALE_REPLICAS',
        priority: 'CRITICAL',
        target_type: 'DEPLOYMENT',
        target_name: 'checkout-api',
      },
      rcaAgentsSummary: {
        metricsSub: '12 bước • 2 rủi ro',
        logSub: '3 dấu hiệu lỗi',
        k8sEventSub: '1 sự kiện K8s',
        historySub: '2 ca tương đồng',
        rcaConfidencePct: 91,
        evidenceStatus: 'CONFIRMED',
        agentOutputs,
        logEvidenceItems: [],
        k8sEventEvidenceItems: [],
        similarIncidentIds: ['INC-901', 'INC-877'],
        recentServiceIncidents: [],
      },
    },
  };
}

describe('Multi-Agent Per-Agent Interactive Inspector', () => {
  test('estimateLinearSlope accurately classifies steep rise, steady rise, drop, and stable trends', () => {
    const steep = estimateLinearSlope([10, 15, 20, 25, 30], { steepThreshold: 2.0, steadyThreshold: 0.4 });
    expect(steep.slope).toBe(5);
    expect(steep.trend).toBe('STEEP_UPWARD');

    const steady = estimateLinearSlope([50, 51, 52, 53], { steepThreshold: 2.0, steadyThreshold: 0.4 });
    expect(steady.slope).toBe(1);
    expect(steady.trend).toBe('STEADY_INCREASE');

    const flat = estimateLinearSlope([20, 20, 20, 20], { steepThreshold: 2.0, steadyThreshold: 0.4 });
    expect(flat.slope).toBe(0);
    expect(flat.trend).toBe('STABLE');

    const drop = estimateLinearSlope([90, 80, 70, 60], { steepThreshold: 2.0, steadyThreshold: 0.4 });
    expect(drop.slope).toBe(-10);
    expect(drop.trend).toBe('STEEP_DOWNWARD');
  });

  test('clicking each of the 6 agents in Diagram 1 Stage 04 opens its tailored inspector popup', () => {
    const props = buildSamplePipelineProps();
    render(<AIPipelineFlowCanvas {...props} />);

    // Agent 1: Metrics Agent
    fireEvent.click(screen.getByTestId('agent-card-metrics'));
    expect(screen.getByText(/AGENT 1 • METRICS AGENT/i)).toBeInTheDocument();
    expect(screen.getByText(/Độ dốc \+5\.00\/bước \(40\.0 → 95\.0\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Linear Slope/i)).not.toBeInTheDocument();

    // Agent 2: Log Agent
    fireEvent.click(screen.getByTestId('agent-card-log'));
    expect(screen.getByText(/AGENT 2 • LOG AGENT/i)).toBeInTheDocument();
    expect(screen.getByText(/Quét 120 dòng → giữ lại 3 dòng lỗi nghiêm trọng/i)).toBeInTheDocument();
    expect(screen.getByText(/Upstream DB connection timeout/i)).toBeInTheDocument();

    // Agent 3: K8s Event Agent
    fireEvent.click(screen.getByTestId('agent-card-k8s_event'));
    expect(screen.getByText(/AGENT 3 • K8S EVENT AGENT/i)).toBeInTheDocument();
    expect(screen.getByText(/v2\.4\.0 → v2\.4\.1/i)).toBeInTheDocument();
    expect(screen.getByText(/BackOff/i)).toBeInTheDocument();

    // Agent 4: History Agent
    fireEvent.click(screen.getByTestId('agent-card-history'));
    expect(screen.getByText(/AGENT 4 • HISTORY AGENT/i)).toBeInTheDocument();
    expect(screen.getByText(/Đang giữ 2 \/ tối đa 10 ca tương đồng/i)).toBeInTheDocument();
    expect(screen.getByText(/INC-901/i)).toBeInTheDocument();
    expect(screen.queryByText(/cho Agent 5/i)).not.toBeInTheDocument();

    // Agent 5: Root Cause Agent (16 causes)
    fireEvent.click(screen.getByTestId('agent-card-rca'));
    expect(screen.getByText(/AGENT 5/i)).toBeInTheDocument();
    expect(screen.getByText(/16 nguyên nhân/i)).toBeInTheDocument();
    expect(screen.getByText(/Quá tải lưu lượng truy cập \(Traffic Surge\)/i)).toBeInTheDocument();

    // Agent 6: Recommendation Agent (10 actions + 3-step playbook)
    fireEvent.click(screen.getByTestId('agent-card-recommendation'));
    expect(screen.getByText(/AGENT 6/i)).toBeInTheDocument();
    expect(screen.getByText(/kubectl scale deployment\/checkout-api --replicas=4/i)).toBeInTheDocument();
  });

  test('clicking agents in Diagram 2 opens detailed inspector popovers while preserving 16-cause toggle', () => {
    const props = buildSamplePipelineProps();
    render(<AIPipelineFlowCanvas {...props} />);

    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    expect(screen.getByTestId('branched-pipeline-section')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-agent-metrics'));
    expect(screen.getByText(/AGENT 1 • METRICS AGENT/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-agent-log'));
    expect(screen.getByText(/AGENT 2 • LOG AGENT/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-agent-k8s_event'));
    expect(screen.getByText(/AGENT 3 • K8S EVENT AGENT/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-agent-history'));
    expect(screen.getByText(/AGENT 4 • HISTORY AGENT/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-agent-rca'));
    expect(screen.getByText(/AGENT 5/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-agent-recommendation'));
    expect(screen.getByText(/AGENT 6/i)).toBeInTheDocument();

    // Compact 16-cause card still expands normally on click
    fireEvent.click(screen.getByTestId('d2-causes-compact'));
    expect(screen.getByTestId('d2-cause-traffic_overload')).toBeInTheDocument();
  });

  test('computes OLS slope and uses fallback evidence cleanly when agentOutputs is absent', () => {
    const props = buildSamplePipelineProps();
    props.pipelineContext.rcaAgentsSummary.agentOutputs = null;
    props.pipelineContext.rcaAgentsSummary.logEvidenceItems = ['ERROR upstream timeout'];
    props.pipelineContext.rcaAgentsSummary.k8sEventEvidenceItems = ['Warning Unhealthy readiness probe failed'];

    render(<AIPipelineFlowCanvas {...props} />);

    fireEvent.click(screen.getByTestId('agent-card-metrics'));
    expect(screen.getByText(/\+5\.00\/bước/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('agent-card-log'));
    expect(screen.getByText(/ERROR upstream timeout/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('agent-card-k8s_event'));
    expect(screen.getByText(/readiness probe failed/i)).toBeInTheDocument();
  });

  test('mobile vertical flow toggles inline agent inspection panels across Diagram 1 and Diagram 2', () => {
    mockObservedWidth = 390;
    mockObservedHeight = 844;
    const props = buildSamplePipelineProps();
    render(<AIPipelineFlowCanvas {...props} />);

    expect(screen.getByTestId('ai-pipeline-mobile-vertical')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mv-agent-metrics'));
    expect(screen.getByTestId('mv-agent-detail-metrics')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mv-agent-rca'));
    expect(screen.getByTestId('mv-agent-detail-rca')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mv-agent-recommendation'));
    expect(screen.getByTestId('mv-agent-detail-recommendation')).toBeInTheDocument();

    // Also works in Mobile Diagram 2
    fireEvent.click(screen.getByTestId('mobile-switch-diagram-2'));
    fireEvent.click(screen.getByTestId('mv-agent-log'));
    expect(screen.getByTestId('mv-agent-detail-log')).toBeInTheDocument();
  });

  test('clicking an agent card still opens its popover immediately after panning the canvas', () => {
    const props = buildSamplePipelineProps();
    render(<AIPipelineFlowCanvas {...props} />);

    const canvas = screen.getByTestId('ai-pipeline-desktop-canvas');
    fireEvent.mouseDown(canvas, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(canvas, { clientX: 180, clientY: 130 });
    fireEvent.mouseUp(canvas);

    fireEvent.mouseDown(screen.getByTestId('agent-card-metrics'), { button: 0 });
    fireEvent.click(screen.getByTestId('agent-card-metrics'));
    expect(screen.getByText(/AGENT 1 • METRICS AGENT/i)).toBeInTheDocument();
  });

  test('does not display SCALE_DOWN optimization badges when CrashLoopBackOff or reactive rule is active', () => {
    const props = buildSamplePipelineProps();
    props.podCount = 3;
    props.liveMetrics = {
      cpu: { latest: '3.0' },
      ram: { latest: '35.5' },
      disk: { latest: '12.8' },
      latency: { latest: '1.14' },
      request_rate: { latest: '0.65' },
      http_5xx_rate: { latest: '0.00' },
      pod_restart_count: { latest: '3' },
    };
    props.prediction = {
      status: 'RISK_DETECTED',
      prediction_type: 'SCALE_DOWN_CANDIDATE',
      confidence_score: 0.825,
      risk_score: 0.825,
      risk_outputs: {
        CPU_OVERLOAD: { confidence: 0.32 },
        OOM: { confidence: 0.0 },
        HIGH_LATENCY: { confidence: 0.25 },
        DISK_FULL: { confidence: 0.34 },
        HTTP_5XX_SPIKE: { confidence: 0.32 },
        TRAFFIC_OVERLOAD: { confidence: 0.08 },
        SCALE_DOWN_CANDIDATE: { confidence: 0.825 },
      },
    };
    props.pipelineContext.openServiceIncidentsCount = 2;
    props.pipelineContext.latestIncident = {
      incident_id: 'INC-CRASH-1',
      title: 'Pod bị kẹt vòng lặp CrashLoopBackOff trên testagent4-store-app',
      cause: 'Pod bị kẹt vòng lặp CrashLoopBackOff',
      root_cause: 'Unstable application pod',
      severity: 'HIGH',
    };

    render(<AIPipelineFlowCanvas {...props} />);

    expect(screen.queryByText(/SCALE_DOWN_OPT/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Đang tối ưu Pod/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/TỐI ƯU HÓA/i)).not.toBeInTheDocument();
    expect(screen.getByText(/CrashLoopBackOff/i)).toBeInTheDocument();
  });
});
