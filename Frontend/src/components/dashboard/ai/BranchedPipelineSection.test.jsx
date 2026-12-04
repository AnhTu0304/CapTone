import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import AIPipelineFlowCanvas from './AIPipelineFlowCanvas';
import {
  BRANCHED_ACTIONS,
  BRANCHED_CONTEXT_AGENTS,
  BRANCHED_ROOT_CAUSES,
} from './BranchedPipelineCatalog';

beforeAll(() => {
  global.ResizeObserver = class ResizeObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe() {
      this.cb([{ contentRect: { width: 1440, height: 860 } }]);
    }
    disconnect() {}
  };
});

describe('Diagram 2 Branched Pipeline Architecture (Full 01->03 + 4 Agents -> 16 Root Causes -> 10 Actions -> 07)', () => {
  test('catalog maintains exact counts: 4 independent context agents, 16 root causes, 10 actions', () => {
    expect(BRANCHED_CONTEXT_AGENTS).toHaveLength(4);
    expect(BRANCHED_ROOT_CAUSES).toHaveLength(16);
    expect(BRANCHED_ACTIONS).toHaveLength(10);

    expect(new Set(BRANCHED_ROOT_CAUSES.map((c) => c.code)).size).toBe(16);
    expect(new Set(BRANCHED_ACTIONS.map((a) => a.code)).size).toBe(10);
  });

  test('renders full Diagram 2 front+branched stages underneath Diagram 1, expands all stages, and simulates end-to-end flow', () => {
    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
      />
    );

    // Ban đầu đang ở Sơ đồ 1 -> hiển thị Sơ đồ 1 và chưa hiển thị Sơ đồ 2
    expect(screen.getByText('Multi-Agent RCA')).toBeInTheDocument();
    expect(screen.getByText(/Rule Engine — 6 Luật Ngưỡng Tĩnh & K8s Reactive/i)).toBeInTheDocument();
    expect(screen.queryByTestId('branched-pipeline-section')).not.toBeInTheDocument();

    // Nút chuyển giữa Sơ đồ 1 và Sơ đồ 2 trên toolbar
    const switchDiagram1Btn = screen.getByTestId('switch-diagram-1');
    const switchDiagram2Btn = screen.getByTestId('switch-diagram-2');
    expect(switchDiagram1Btn).toBeInTheDocument();
    expect(switchDiagram2Btn).toBeInTheDocument();

    // Chuyển sang Sơ đồ 2 -> Sơ đồ 2 hiển thị đầy đủ, Sơ đồ 1 ẩn gọn đi và không còn hàng banner Sơ đồ 2
    fireEvent.click(switchDiagram2Btn);
    expect(screen.getByTestId('branched-pipeline-section')).toBeInTheDocument();
    expect(screen.queryByText('Multi-Agent RCA')).not.toBeInTheDocument();
    expect(screen.queryByText(/Sơ Đồ 2 • Kiến Trúc Toàn Luồng/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('d2-mode-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('d2-toggle-causes-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('d2-toggle-actions-btn')).not.toBeInTheDocument();

    // Khối 00 Target Service ở đầu luồng + 2 rãnh thu thập Log/K8s Event
    expect(screen.getByTestId('d2-service-node')).toBeInTheDocument();
    expect(screen.getByTestId('d2-service-node').textContent).toMatch(/ecommerce-store-app/i);
    expect(screen.getByTestId('d2-pill-00')).toBeInTheDocument();
    expect(screen.getByTestId('d2-collector-log-rail')).toBeInTheDocument();
    expect(screen.getByTestId('d2-collector-k8s-rail')).toBeInTheDocument();

    // Đoạn đầu đầy đủ của Sơ đồ 2 (01 Viễn trắc, 02 AI Hub, Rule Engine hàng ngang, 03 7 Đầu Rủi Ro)
    expect(screen.getByTestId('d2-telemetry-compact')).toBeInTheDocument();
    expect(screen.getByTestId('d2-rule-compact')).toBeInTheDocument();
    expect(screen.getByTestId('d2-pill-RULE')).toBeInTheDocument();
    expect(screen.getByTestId('d2-risks-compact')).toBeInTheDocument();

    // 4 Agent độc lập tách rời
    expect(screen.getByTestId('d2-agent-metrics')).toBeInTheDocument();
    expect(screen.getByTestId('d2-agent-log')).toBeInTheDocument();
    expect(screen.getByTestId('d2-agent-k8s_event')).toBeInTheDocument();
    expect(screen.getByTestId('d2-agent-history')).toBeInTheDocument();

    // Mở rộng toàn bộ cả 8 Metrics + 6 Luật + 7 Rủi ro + 16 Nguyên nhân + 10 Action bằng 1 nút hoặc từng nút
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    expect(screen.getByTestId('d2-metric-cpu')).toBeInTheDocument();
    expect(screen.getByTestId('d2-metric-replica_count')).toBeInTheDocument();
    expect(screen.getByTestId('d2-rule-R1')).toBeInTheDocument();
    expect(screen.getByTestId('d2-rule-R6')).toBeInTheDocument();
    expect(screen.getByTestId('d2-risk-cpu_overload')).toBeInTheDocument();
    expect(screen.getByTestId('d2-risk-scale_down')).toBeInTheDocument();

    BRANCHED_ROOT_CAUSES.forEach((c) => {
      expect(screen.getByTestId(`d2-cause-${c.code}`)).toBeInTheDocument();
    });
    BRANCHED_ACTIONS.forEach((a) => {
      expect(screen.getByTestId(`d2-action-${a.code}`)).toBeInTheDocument();
    });

    // Click thử 'deployment_failure' -> Rule R4/R5 sáng, ROLLBACK_DEPLOYMENT & cổng HITL sáng
    fireEvent.click(screen.getByTestId('d2-cause-deployment_failure'));
    expect(screen.getByTestId('d2-service-node').textContent).toMatch(/Mô phỏng lỗi/i);
    expect(screen.getByTestId('d2-cause-deployment_failure').textContent).toMatch(/MÔ PHỎNG/i);
    expect(screen.getByTestId('d2-action-ROLLBACK_DEPLOYMENT').textContent).toMatch(/ĐANG CHỌN/i);
    expect(screen.getByTestId('d2-gate-HITL').textContent).toMatch(/LUỒNG ĐANG CHẠY QUA ĐÂY/i);
    expect(screen.getByTestId('d2-rule-R4').textContent).toMatch(/VI PHẠM/i);

    // Click thử 'cpu_saturation' -> SCALE_REPLICAS & cổng AUTO + Rule R1
    fireEvent.click(screen.getByTestId('d2-cause-cpu_saturation'));
    expect(screen.getByTestId('d2-cause-cpu_saturation').textContent).toMatch(/MÔ PHỎNG/i);
    expect(screen.getByTestId('d2-action-SCALE_REPLICAS').textContent).toMatch(/ĐANG CHỌN/i);
    expect(screen.getByTestId('d2-gate-AUTO').textContent).toMatch(/LUỒNG ĐANG CHẠY QUA ĐÂY/i);
    expect(screen.getByTestId('d2-rule-R1').textContent).toMatch(/VI PHẠM/i);

    // Chuyển Hậu kiểm 60s sang "Chưa phục hồi" -> Re-RCA & Leo thang Cấp 2 sang RESTART_POD
    fireEvent.click(screen.getByTestId('d2-verify-unrecovered-btn'));
    expect(screen.getByTestId('d2-verify-card').textContent).toMatch(/CHƯA HỒI PHỤC/i);
    expect(screen.getByTestId('d2-action-RESTART_POD').textContent).toMatch(/LEO THANG CẤP 2/i);
    expect(screen.getByTestId('d2-action-SCALE_REPLICAS').textContent).toMatch(/CẤP 1 \(CHƯA ĐẠT\)/i);

    // Chuyển lại "Đã phục hồi" -> quay lại SCALE_REPLICAS & Auto-Resolve
    fireEvent.click(screen.getByTestId('d2-verify-recovered-btn'));
    expect(screen.getByTestId('d2-verify-card').textContent).toMatch(/ĐÃ HỒI PHỤC/i);
    expect(screen.getByTestId('d2-action-SCALE_REPLICAS').textContent).toMatch(/ĐANG CHỌN/i);

    // Click 'database_cache_utilization' -> NO_ACTION & cổng AUDIT
    fireEvent.click(screen.getByTestId('d2-cause-database_cache_utilization'));
    expect(screen.getByTestId('d2-action-NO_ACTION').textContent).toMatch(/ĐANG CHỌN/i);
    expect(screen.getByTestId('d2-gate-AUDIT').textContent).toMatch(/LUỒNG ĐANG CHẠY QUA ĐÂY/i);

    // Thoát mô phỏng về Live
    fireEvent.click(screen.getByTestId('d2-back-to-live-btn'));
    expect(screen.getByTestId('d2-service-node').textContent).toMatch(/2 Pod • Online/i);
    expect(screen.queryByTestId('d2-back-to-live-btn')).not.toBeInTheDocument();

    // Chuyển ngược về Sơ đồ 1 -> hiển thị lại Sơ đồ 1 nguyên vẹn
    fireEvent.click(switchDiagram1Btn);
    expect(screen.getByText('Multi-Agent RCA')).toBeInTheDocument();
    expect(screen.queryByTestId('branched-pipeline-section')).not.toBeInTheDocument();
  });

  test('Diagram 2 live Circuit Breaker / UNKNOWN / NO_ACTION state stays consistent with Diagram 1', () => {
    const mockPipelineContext = {
      openServiceIncidentsCount: 2,
      totalServiceIncidentsCount: 5,
      activePoliciesCount: 7,
      autoPoliciesCount: 5,
      hitlPoliciesCount: 2,
      pendingServiceApprovalsCount: 0,
      isCircuitBreakerTripped: true,
      policyMeta: { cooldownSec: 60 },
      latestIncident: {
        id: 'inc-unknown-1',
        root_cause: 'UNKNOWN',
        root_cause_category: 'UNKNOWN',
        severity: 'LOW',
        status: 'OPEN',
        description: 'Chưa xác định nguyên nhân trên ecommerce-store-app',
      },
      latestRecommendation: {
        action: 'NO_ACTION',
        reasoning: 'Chỉ số tải ở mức thấp kéo dài, thu hẹp số lượng replica (về 2 replicas) để tối ưu hóa tài nguyên',
      },
      latestAutoAction: {
        id: 'act-prev-scale',
        action: 'SCALE_REPLICAS',
        status: 'SUCCEEDED',
      },
      rcaAgentsSummary: {
        metricsSub: '12 bước thực',
        logSub: '0 lỗi log',
        k8sEventSub: 'Không bất thường',
        historySub: '5 lịch sử DV',
        rcaConfidencePct: 30,
      },
      recoveryStats: {
        totalActions: 15,
        succeededCount: 5,
        failedCount: 10,
        successRate: 33,
      },
      actionTimeline: [],
    };

    const mockSeriesSummaries = [
      { key: 'cpu', latest: '12.5', avg: '12.0', max: '15.0' },
      { key: 'ram', latest: '44.0', avg: '43.5', max: '46.0' },
      { key: 'disk', latest: '30.0', avg: '30.0', max: '30.5' },
      { key: 'latency', latest: '45', avg: '42', max: '60' },
      { key: 'http_5xx_rate', latest: '0.0', avg: '0.0', max: '0.0' },
      { key: 'pod_restart_count', latest: '0', avg: '0', max: '0' },
      { key: 'replica_count', latest: '2', avg: '2', max: '2' },
    ];

    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={mockSeriesSummaries}
        pipelineContext={mockPipelineContext}
      />
    );

    // Sơ đồ 1: hiển thị NO_ACTION (Ngắt mạch), 15 đã thử (24h), 33%
    expect(screen.getByText(/Giám sát an toàn \(Ngắt mạch\)/i)).toBeInTheDocument();
    expect(screen.getByText(/15 đã thử \(24h\)/i)).toBeInTheDocument();
    expect(screen.getByText(/33%/i)).toBeInTheDocument();

    // Chuyển sang Sơ đồ 2 và mở rộng tất cả nhánh
    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));

    // Đồng bộ Action & Policy Gate: NO_ACTION + AUDIT sáng, KHÔNG lấy SCALE_REPLICAS / AUTO cũ
    expect(screen.getByTestId('d2-cause-unknown').textContent).toMatch(/ĐANG CHẠY/i);
    expect(screen.getByTestId('d2-action-NO_ACTION').textContent).toMatch(/ĐANG CHỌN/i);
    expect(screen.getByTestId('d2-action-SCALE_REPLICAS').textContent).not.toMatch(/ĐANG CHỌN/i);
    expect(screen.getByTestId('d2-gate-AUDIT').textContent).toMatch(/LUỒNG ĐANG CHẠY QUA ĐÂY/i);
    expect(screen.getByTestId('d2-gate-AUTO').textContent).not.toMatch(/LUỒNG ĐANG CHẠY QUA ĐÂY/i);

    // Không hiển thị nhầm lý do Scale-Down cũ khi đang NO_ACTION
    expect(screen.getByTestId('branched-pipeline-section').textContent).not.toMatch(/thu hẹp số lượng replica/i);

    // Log Agent (0 lỗi log) và K8s Event Agent (Không bất thường) hiển thị 'Đã quét (0 lỗi)', không gắn sai 'Có bằng chứng'
    expect(screen.getByTestId('d2-agent-metrics').textContent).toMatch(/Có bằng chứng/i);
    expect(screen.getByTestId('d2-agent-log').textContent).toMatch(/Đã quét \(0 lỗi\)/i);
    expect(screen.getByTestId('d2-agent-log').textContent).not.toMatch(/Có bằng chứng/i);
    expect(screen.getByTestId('d2-agent-k8s_event').textContent).toMatch(/Đã quét \(0 lỗi\)/i);
    expect(screen.getByTestId('d2-agent-k8s_event').textContent).not.toMatch(/Có bằng chứng/i);

    // 07 Hậu Kiểm 60s đồng bộ stats thực tế 24h & trạng thái ngắt mạch
    expect(screen.getByTestId('d2-verify-status-badge').textContent).toMatch(/15 THỬ • NGẮT MẠCH/i);
    expect(screen.getByTestId('d2-verify-live-stats').textContent).toMatch(/24h \(15 thử\): 5 phục hồi • 10 chưa/i);
    expect(screen.getByTestId('d2-verify-live-stats').textContent).toMatch(/33%/i);
  });

  test('Diagram 2 does NOT light up fake RESTART_POD / AUTO branch when only GRU OOM risk triggers with zero open incidents', () => {
    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        prediction={{
          prediction_type: 'OOM',
          confidence_score: 0.84,
          risk_outputs: {
            CPU_OVERLOAD: { confidence: 0.12 },
            OOM: { confidence: 0.84 },
            HIGH_LATENCY: { confidence: 0.87 },
            DISK_FULL: { confidence: 0.1 },
            HTTP_5XX_SPIKE: { confidence: 0.0 },
            TRAFFIC_OVERLOAD: { confidence: 0.25 },
            SCALE_DOWN_CANDIDATE: { confidence: 0.0 },
          },
        }}
        seriesSummaries={[
          { key: 'cpu', latest: '22.0', avg: '20.0', max: '25.0' },
          { key: 'ram', latest: '72.0', avg: '68.0', max: '74.0' },
          { key: 'disk', latest: '30.0', avg: '30.0', max: '30.0' },
          { key: 'latency', latest: '950', avg: '700', max: '1200' },
          { key: 'http_5xx_rate', latest: '0.0', avg: '0.0', max: '0.0' },
          { key: 'pod_restart_count', latest: '0', avg: '0', max: '0' },
          { key: 'replica_count', latest: '2', avg: '2', max: '2' },
        ]}
        pipelineContext={{
          openServiceIncidentsCount: 0,
          totalServiceIncidentsCount: 0,
          latestIncident: null,
          latestRecommendation: null,
          latestAutoAction: null,
          isCircuitBreakerTripped: false,
          recoveryStats: { totalActions: 0, succeededCount: 0, failedCount: 0, successRate: null },
          actionTimeline: [],
        }}
      />
    );

    // Sơ đồ 1: 0 sự cố đang mở, đang thu thập viễn trắc RCA và không tự can thiệp
    expect(screen.getByText(/Sự cố đang mở:/i)).toBeInTheDocument();
    expect(screen.getByText(/Đang thu thập viễn trắc/i)).toBeInTheDocument();
    expect(screen.getByText(/Duy trì hoạt động bình thường \(Không can thiệp\)/i)).toBeInTheDocument();

    // Chuyển sang Sơ đồ 2 và mở rộng tất cả
    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));

    // Chế độ hiển thị đang gom ngữ cảnh RCA (0 sự cố), KHÔNG tự bật RESTART_POD / AUTO
    expect(screen.getByTestId('d2-risk-oom_risk').textContent).toMatch(/84%/i);
    expect(screen.getByTestId('d2-agent-metrics').textContent).toMatch(/Đang thu thập/i);
    expect(screen.getByTestId('d2-cause-memory_exhaustion').textContent).not.toMatch(/ĐANG CHẠY/i);
    expect(screen.getByTestId('d2-action-RESTART_POD').textContent).not.toMatch(/ĐANG CHỌN/i);
    expect(screen.getByTestId('d2-gate-AUTO').textContent).not.toMatch(/LUỒNG ĐANG CHẠY QUA ĐÂY/i);
    expect(screen.getByTestId('d2-gate-AUTO').textContent).toMatch(/Trạng thái chờ/i);
  });

  test('bottom toolbar toggle-all button expands and collapses all branches in both Diagram 1 and Diagram 2', () => {
    const { container } = render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
      />
    );

    const toolbar = container.querySelector('.canvas-bottom-toolbar');
    const toggleBtn = screen.getByTestId('d2-toggle-all-btn');
    expect(toolbar).toContainElement(toggleBtn);
    expect(toggleBtn.textContent).toBe('+ Mở rộng tất cả');

    // Sơ đồ 1: bấm + Mở rộng tất cả -> các cột 01, 03, 06 & Rule mở rộng toàn bộ
    expect(screen.queryByTestId('expanded-rule-R1')).not.toBeInTheDocument();
    fireEvent.click(toggleBtn);
    expect(toggleBtn.textContent).toBe('− Thu gọn tất cả');

    // Bấm lại − Thu gọn tất cả -> thu gọn lại Sơ đồ 1
    fireEvent.click(toggleBtn);
    expect(toggleBtn.textContent).toBe('+ Mở rộng tất cả');

    // Chuyển sang Sơ đồ 2 -> nút vẫn nằm ở toolbar dưới, điều khiển toàn bộ 5 nhóm của Sơ đồ 2
    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    const branchSection = screen.getByTestId('branched-pipeline-section');
    expect(toolbar).toContainElement(screen.getByTestId('d2-toggle-all-btn'));
    expect(branchSection).not.toContainElement(screen.getByTestId('d2-toggle-all-btn'));

    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    expect(screen.getByTestId('d2-toggle-all-btn').textContent).toBe('− Thu gọn tất cả');
    expect(screen.getByTestId('d2-cause-cpu_saturation')).toBeInTheDocument();
    expect(screen.getByTestId('d2-action-SCALE_REPLICAS')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    expect(screen.getByTestId('d2-toggle-all-btn').textContent).toBe('+ Mở rộng tất cả');
    expect(screen.queryByTestId('d2-cause-cpu_saturation')).not.toBeInTheDocument();
  });

  test('wires 04A->04B strictly by cause.agents, 06A->06B directly per action, and omits AUDIT->07 wire & port', () => {
    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
      />
    );

    fireEvent.click(screen.getByTestId('switch-diagram-2'));

    // 06B -> 07 chỉ nối AUTO và HITL; AUDIT (Circuit Breaker & Audit) dừng tại Audit Log
    expect(screen.getByTestId('d2-gate-verify-AUTO')).toBeInTheDocument();
    expect(screen.getByTestId('d2-gate-verify-HITL')).toBeInTheDocument();
    expect(screen.queryByTestId('d2-gate-verify-AUDIT')).not.toBeInTheDocument();
    expect(screen.getByTestId('d2-gate-out-port-AUTO')).toBeInTheDocument();
    expect(screen.getByTestId('d2-gate-out-port-HITL')).toBeInTheDocument();
    expect(screen.queryByTestId('d2-gate-out-port-AUDIT')).not.toBeInTheDocument();

    // Khi 06A thu gọn: vẫn dùng 3 dây gom vào 3 cổng
    expect(screen.getByTestId('d2-act-gate-AUTO')).toBeInTheDocument();
    expect(screen.getByTestId('d2-act-gate-HITL')).toBeInTheDocument();
    expect(screen.getByTestId('d2-act-gate-AUDIT')).toBeInTheDocument();

    // Mở rộng toàn bộ nhánh
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));

    // 04A -> 04B: mọi cặp (agent, cause) khớp 100% với cause.agents trong catalog
    BRANCHED_CONTEXT_AGENTS.forEach((ag) => {
      BRANCHED_ROOT_CAUSES.forEach((cause) => {
        const edgeId = `d2-ag-${ag.id}-to-${cause.code}`;
        if ((cause.agents || []).includes(ag.id)) {
          expect(screen.getByTestId(edgeId)).toBeInTheDocument();
        } else {
          expect(screen.queryByTestId(edgeId)).not.toBeInTheDocument();
        }
      });
    });

    // 06A -> 06B: từng action nối thẳng từ port riêng tới đúng defaultBranch
    BRANCHED_ACTIONS.forEach((act) => {
      expect(screen.getByTestId(`d2-act-${act.code}-to-${act.defaultBranch}`)).toBeInTheDocument();
    });
    expect(screen.queryByTestId('d2-act-gate-AUTO')).not.toBeInTheDocument();

    // Mô phỏng sự cố cpu_saturation: chỉ các agent thuộc cpuCause.agents mới sáng dây
    fireEvent.click(screen.getByTestId('d2-cause-cpu_saturation'));
    const cpuCause = BRANCHED_ROOT_CAUSES.find((c) => c.code === 'cpu_saturation');
    BRANCHED_CONTEXT_AGENTS.forEach((ag) => {
      const edgeId = `d2-ag-${ag.id}-to-cpu_saturation`;
      if ((cpuCause.agents || []).includes(ag.id)) {
        expect(screen.getByTestId(edgeId)).toHaveAttribute('data-active', 'true');
      } else {
        expect(screen.queryByTestId(edgeId)).not.toBeInTheDocument();
      }
    });
    const cpuActionTargetBranch = cpuCause.policyBranch || 'AUTO';
    expect(screen.getByTestId(`d2-act-${cpuCause.primaryActionCode}-to-${cpuActionTargetBranch}`)).toHaveAttribute(
      'data-active',
      'true'
    );
  });

  test('highlights overridden runtime gate path (AUTO action escalated to HITL) and keeps AUDIT disconnected from verify', () => {
    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        pipelineContext={{
          openServiceIncidentsCount: 1,
          latestIncident: { cause: 'cpu_saturation', severity: 'CRITICAL' },
          pendingServiceApprovalsCount: 1,
          latestHitlApproval: { action_code: 'SCALE_REPLICAS', status: 'PENDING' },
        }}
      />
    );

    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));

    // SCALE_REPLICAS mặc định là AUTO nhưng đang bị giữ ở HITL -> dây nối trực tiếp từ SCALE_REPLICAS sang HITL sáng
    expect(screen.queryByTestId('d2-act-SCALE_REPLICAS-to-AUTO')).not.toBeInTheDocument();
    expect(screen.getByTestId('d2-act-SCALE_REPLICAS-to-HITL')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('d2-gate-verify-HITL')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('d2-gate-verify-AUTO')).toHaveAttribute('data-active', 'false');
    expect(screen.queryByTestId('d2-gate-verify-AUDIT')).not.toBeInTheDocument();

    // Khi Circuit Breaker ngắt mạch -> NO_ACTION đi vào AUDIT và không nối sang Hậu Kiểm 60s
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        pipelineContext={{
          openServiceIncidentsCount: 1,
          latestIncident: { cause: 'cpu_saturation', severity: 'CRITICAL' },
          isCircuitBreakerTripped: true,
        }}
      />
    );

    expect(screen.getByTestId('d2-act-NO_ACTION-to-AUDIT')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('d2-gate-verify-AUTO')).toHaveAttribute('data-active', 'false');
    expect(screen.getByTestId('d2-gate-verify-HITL')).toHaveAttribute('data-active', 'false');
    expect(screen.queryByTestId('d2-gate-verify-AUDIT')).not.toBeInTheDocument();
  });

  test('synchronizes sweep scanhead right-to-left T12->T1 matching live telemetry shift direction', () => {
    const timesteps = Array.from({ length: 12 }, (_, idx) => ({
      stepLabel: `T${idx + 1}`,
      cpu: 10 + idx,
      ram: 40,
      disk: 12,
      latency: 8,
      request_rate: 1,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      replica_count: 2,
    }));

    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        currentActiveStep={4}
        totalSteps={12}
        timesteps={timesteps}
      />
    );

    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    expect(screen.getByText(/T9 \(Đầu gom mới\)/i)).toBeInTheDocument();

    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        currentActiveStep={12}
        totalSteps={12}
        timesteps={timesteps}
      />
    );

    expect(screen.getByText(/T1 \(Đủ 12 bước -> AI\)/i)).toBeInTheDocument();
  });

  test('toggles between SVG chart and 12-step realtime table on click while preserving metric filters', () => {
    const timesteps = Array.from({ length: 12 }, (_, idx) => ({
      stepLabel: `T${idx + 1}`,
      displayTime: `12:41:${String(10 + idx).padStart(2, '0')}`,
      cpu: 2 + idx * 0.2,
      ram: 51,
      disk: 12,
      latency: 8 + idx,
      request_rate: 0.4,
      http_5xx_rate: 0,
      pod_restart_count: 0,
      replica_count: 2,
    }));

    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        currentActiveStep={4}
        totalSteps={12}
        timesteps={timesteps}
      />
    );

    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));

    // Mặc định hiển thị biểu đồ SVG, chưa hiện bảng realtime
    expect(screen.getByTestId('d2-chart-view')).toBeInTheDocument();
    expect(screen.queryByTestId('d2-table-view')).not.toBeInTheDocument();

    // Click trực tiếp lên vùng biểu đồ -> ẩn biểu đồ, đổi sang bảng 12 bước realtime
    fireEvent.click(screen.getByTestId('d2-chart-view'));
    expect(screen.queryByTestId('d2-chart-view')).not.toBeInTheDocument();
    const tableView = screen.getByTestId('d2-table-view');
    expect(tableView).toBeInTheDocument();
    expect(tableView.textContent).toContain('Mốc');
    expect(tableView.textContent).toContain('Thời điểm');
    expect(tableView.textContent).toContain('12:41:10');
    expect(tableView.textContent).toContain('4.2%');

    // Click thẻ Metric Input bên trái (Latency) trong lúc đang xem bảng -> đánh dấu cột Latency nhưng giữ nguyên chế độ bảng
    fireEvent.click(screen.getByTestId('d2-metric-latency'));
    expect(screen.getByTestId('d2-table-view')).toBeInTheDocument();
    expect(screen.getByTestId('d2-metric-readout').textContent).toMatch(/19(?:\.0)?\s*ms/i);
    expect(screen.getByTestId('d2-m-latency')).toHaveAttribute('data-active', 'true');

    // Click trực tiếp vào bảng -> ẩn bảng, quay lại biểu đồ SVG
    fireEvent.click(screen.getByTestId('d2-table-view'));
    expect(screen.getByTestId('d2-chart-view')).toBeInTheDocument();
    expect(screen.queryByTestId('d2-table-view')).not.toBeInTheDocument();

    // Click nút chuyển chế độ trên thanh điều khiển cũng đổi qua lại biểu đồ <-> bảng
    fireEvent.click(screen.getByTestId('d2-view-toggle-btn'));
    expect(screen.getByTestId('d2-table-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('d2-view-toggle-btn'));
    expect(screen.getByTestId('d2-chart-view')).toBeInTheDocument();

    // Click nút Tất cả (8) -> trở về hiển thị cả 8 chỉ số
    fireEvent.click(screen.getByTestId('d2-metric-pill-all'));
    expect(screen.getByTestId('d2-metric-readout').textContent).toMatch(/Nhấn biểu đồ/i);
  });

  test('does NOT highlight false unrecovered loop, fake History evidence, or stale AUTO success when live SLA is clean under NO_ACTION cooldown', () => {
    const mockHealthySummaries = [
      { key: 'cpu', latest: '4.0', avg: '4.0', max: '6.0' },
      { key: 'ram', latest: '33.0', avg: '33.0', max: '35.0' },
      { key: 'disk', latest: '12.0', avg: '12.0', max: '12.0' },
      { key: 'latency', latest: '1.0', avg: '1.0', max: '2.0' },
      { key: 'http_5xx_rate', latest: '0.0', avg: '0.0', max: '0.0' },
      { key: 'pod_restart_count', latest: '0', avg: '0', max: '0' },
      { key: 'replica_count', latest: '2', avg: '2', max: '2' },
    ];

    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={mockHealthySummaries}
        pipelineContext={{
          openServiceIncidentsCount: 1,
          totalServiceIncidentsCount: 17,
          activePoliciesCount: 7,
          autoPoliciesCount: 5,
          hitlPoliciesCount: 2,
          pendingServiceApprovalsCount: 0,
          isCircuitBreakerTripped: true,
          policyMeta: { cooldownSec: 60 },
          latestIncident: {
            id: 'inc-unknown-cb',
            root_cause: 'UNKNOWN',
            severity: 'LOW',
            status: 'OPEN',
            title: 'UNKNOWN trên dịch vụ ecommerce-store-app',
          },
          latestRecommendation: {
            action: 'NO_ACTION',
            reasoning: 'Chưa đủ bằng chứng — Ngắt mạch an toàn',
          },
          latestAutoAction: {
            id: 'act-old-auto',
            action_code: 'SCALE_REPLICAS',
            execution_mode: 'AUTO',
            execution_status: 'SUCCEEDED',
          },
          rcaAgentsSummary: {
            metricsSub: '12 bước thực',
            logSub: '0 lỗi log',
            k8sEventSub: 'Không bất thường',
            historySub: '17 lịch sử DV',
            rcaConfidencePct: 30,
          },
          recoveryStats: {
            totalActions: 23,
            succeededCount: 7,
            failedCount: 16,
            runningCount: 0,
            verifyingCount: 0,
            successRate: 30,
          },
          actionTimeline: [
            {
              id: 'step-23',
              stepIndex: 23,
              actionLabelVi: 'Rollback phiên bản',
              verdictLabel: 'Chưa phục hồi',
              isFailedOrUnrecovered: true,
              isVerifiedRecovered: false,
              isVerifying: false,
              timeStr: '12:50:00',
            },
          ],
        }}
      />
    );

    // Sơ đồ 1 (thu gọn + mở rộng): Nhánh AUTO không hiện nhầm "Thành công" cũ khi đang Circuit Breaker NO_ACTION
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    const autoStageCard = screen.getByText('Nhánh AUTO • K8s Agent').closest('[data-inspector-trigger="true"]');
    expect(autoStageCard.textContent).toMatch(/Sẵn sàng/i);
    expect(autoStageCard.textContent).not.toMatch(/Thành công/i);

    // Multi-Agent RCA & Policy Engine & Audit giữ viền dịu (#CBD5E1) thay vì bật sáng cảnh báo nóng khi telemetry sạch
    const rcaStageCard = screen.getByText('Multi-Agent RCA').closest('[data-inspector-trigger="true"]');
    const policyStageCard = screen.getByText('Policy Engine').closest('[data-inspector-trigger="true"]');
    const auditStageCard = screen.getByText('Circuit Breaker & Audit').closest('[data-inspector-trigger="true"]');
    expect(rcaStageCard.style.border).toMatch(/#CBD5E1|rgb\(203, 213, 225\)/i);
    expect(policyStageCard.style.border).toMatch(/#CBD5E1|rgb\(203, 213, 225\)/i);
    expect(auditStageCard.style.border).toMatch(/#CBD5E1|rgb\(203, 213, 225\)/i);

    // Chuyển sang Sơ đồ 2: 07 Hậu Kiểm không báo đỏ CHƯA HỒI PHỤC & không leo thang Vòng lặp 2 khi 4 tiêu chí SLA đang sạch
    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    expect(screen.getByTestId('d2-verify-status-badge').textContent).toMatch(/23 THỬ • NGẮT MẠCH/i);
    expect(screen.getByTestId('d2-verify-status-badge').textContent).not.toMatch(/CHƯA HỒI PHỤC/i);
    expect(screen.getByTestId('d2-verify-card').textContent).not.toMatch(/Quay về 04B Re-RCA/i);
    expect(screen.getByTestId('d2-causes-compact').textContent).not.toMatch(/Re-RCA sau Action/i);

    // History Agent không gắn sai 'Có bằng chứng' khi không có ca tương tự và live metric đang sạch
    expect(screen.getByTestId('d2-agent-history').textContent).toMatch(/Đã đối chiếu/i);
    expect(screen.getByTestId('d2-agent-history').textContent).not.toMatch(/Có bằng chứng/i);

    // Khi incident đã RESOLVED hết (0 OPEN) -> Policy Engine ở Sơ đồ 1 vẫn giữ viền dịu (không sáng từ recommendation cũ)
    fireEvent.click(screen.getByTestId('switch-diagram-1'));
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={mockHealthySummaries}
        pipelineContext={{
          openServiceIncidentsCount: 0,
          totalServiceIncidentsCount: 17,
          activePoliciesCount: 7,
          autoPoliciesCount: 5,
          hitlPoliciesCount: 2,
          pendingServiceApprovalsCount: 0,
          isCircuitBreakerTripped: false,
          latestIncident: null,
          lastResolvedIncident: { id: 'inc-old', root_cause: 'UNKNOWN', status: 'RESOLVED' },
          latestRecommendation: { action: 'NO_ACTION', reasoning: 'Old' },
          latestAutoAction: null,
          recoveryStats: { totalActions: 23, succeededCount: 7, failedCount: 16, runningCount: 0, verifyingCount: 0, successRate: 30 },
          actionTimeline: [],
        }}
      />
    );
    expect(screen.getByText('Policy Engine').closest('[data-inspector-trigger="true"]').style.border).toMatch(
      /#CBD5E1|rgb\(203, 213, 225\)/i
    );
  });

  test('synchronizes Rule Engine R1 & R2 thresholds with backend RuleEngineService', () => {
    const buildSummaries = ({ cpu, latency, requestRate }) => [
      { key: 'cpu', latest: String(cpu), avg: String(cpu), max: String(cpu) },
      { key: 'ram', latest: '36.6', avg: '36.6', max: '36.6' },
      { key: 'disk', latest: '12.0', avg: '12.0', max: '12.0' },
      { key: 'latency', latest: String(latency), avg: String(latency), max: String(latency) },
      { key: 'request_rate', latest: String(requestRate), avg: String(requestRate), max: String(requestRate) },
      { key: 'http_5xx_rate', latest: '0.0', avg: '0.0', max: '0.0' },
      { key: 'pod_restart_count', latest: '0', avg: '0', max: '0' },
      { key: 'replica_count', latest: '2', avg: '2', max: '2' },
    ];

    // Case 1: 85 r/s & 2 pods (R2 fires even at req/s > 40 & <= 4 pods), while 5% CPU keeps R1 safe
    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ cpu: 5, latency: 1826, requestRate: 85 })}
      />
    );
    expect(screen.getByText(/1\/6 Luật Vi Phạm/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    expect(screen.getByTestId('d2-rule-R2').style.border).toMatch(/#EF4444|rgb\(239, 68, 68\)/i);
    expect(screen.getByTestId('d2-rule-R1').style.border).toMatch(/#FED7AA|rgb\(254, 215, 170\)/i);

    // Case 2: CPU 68% (>65%) & Latency 520ms (>500ms) triggers R1, low RPS (15) keeps R2 safe
    fireEvent.click(screen.getByTestId('switch-diagram-1'));
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ cpu: 68, latency: 520, requestRate: 15 })}
      />
    );
    expect(screen.getByText(/1\/6 Luật Vi Phạm/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('switch-diagram-2'));
    expect(screen.getByTestId('d2-rule-R1').style.border).toMatch(/#EF4444|rgb\(239, 68, 68\)/i);
    expect(screen.getByTestId('d2-rule-R2').style.border).toMatch(/#FED7AA|rgb\(254, 215, 170\)/i);

    // Case 3: Clean metrics keep 0/6 safe
    fireEvent.click(screen.getByTestId('switch-diagram-1'));
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ cpu: 20, latency: 120, requestRate: 15 })}
      />
    );
    expect(screen.getByText(/0\/6 Luật Vi Phạm \(An toàn\)/i)).toBeInTheDocument();

    // Case 4: Light strain (CPU 45%, Latency 443ms, 45 r/s) and high healthy RPS (155 r/s, 24% CPU, 58ms) keep 0/6 safe
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ cpu: 45, latency: 443, requestRate: 45 })}
      />
    );
    expect(screen.getByText(/0\/6 Luật Vi Phạm \(An toàn\)/i)).toBeInTheDocument();

    // Case 5: High RPS (> 60 r/s) paired with heavy strain (> 600ms or > 75% CPU) triggers R2
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ cpu: 78, latency: 58, requestRate: 155 })}
      />
    );
    expect(screen.getByText(/1\/6 Luật Vi Phạm/i)).toBeInTheDocument();
  });

  test('stops showing Nhánh AUTO Đang thực thi once agent_status is COMPLETED and incident/verification closed', () => {
    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        pipelineContext={{
          openServiceIncidentsCount: 0,
          pendingServiceApprovalsCount: 0,
          isCircuitBreakerTripped: false,
          latestAutoAction: {
            id: 'act-23',
            action_code: 'SCALE_REPLICAS',
            execution_mode: 'AUTO',
            execution_status: 'RUNNING',
            result: { agent_status: 'COMPLETED' },
          },
          recoveryStats: { totalActions: 23, succeededCount: 14, failedCount: 9, runningCount: 0, verifyingCount: 0 },
          actionTimeline: [],
        }}
      />
    );

    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    const autoCard = screen.getByText('Nhánh AUTO • K8s Agent').closest('[data-inspector-trigger="true"]');
    expect(autoCard.textContent).toMatch(/Sẵn sàng/i);
    expect(autoCard.textContent).not.toMatch(/Đang thực thi/i);
  });

  test('does not trigger R2 for healthy 45 r/s (48% CPU, 74ms) and preserves HEALTHY GRU risk_outputs percentages', () => {
    const mockNormalPrediction = {
      id: 'live-norm-test-1',
      status: 'HEALTHY',
      prediction_type: 'NORMAL',
      risk_score: 0,
      risk_outputs: {
        CPU_OVERLOAD: { confidence: 0.28 },
        HIGH_LATENCY: { confidence: 0.44 },
        OOM: { confidence: 0.05 },
        DISK_FULL: { confidence: 0.01 },
        HTTP_5XX_SPIKE: { confidence: 0.02 },
        TRAFFIC_OVERLOAD: { confidence: 0.31 },
        SCALE_DOWN_CANDIDATE: { confidence: 0.04 },
      },
    };
    const buildSummaries = ({ cpu, latency, requestRate }) => [
      { key: 'cpu', latest: String(cpu), avg: String(cpu), max: String(cpu) },
      { key: 'ram', latest: '34.6', avg: '34.6', max: '34.6' },
      { key: 'disk', latest: '12.6', avg: '12.6', max: '12.6' },
      { key: 'latency', latest: String(latency), avg: String(latency), max: String(latency) },
      { key: 'request_rate', latest: String(requestRate), avg: String(requestRate), max: String(requestRate) },
      { key: 'http_5xx_rate', latest: '0.0', avg: '0.0', max: '0.0' },
      { key: 'pod_restart_count', latest: '0', avg: '0', max: '0' },
      { key: 'replica_count', latest: '2', avg: '2', max: '2' },
    ];

    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        prediction={mockNormalPrediction}
        seriesSummaries={buildSummaries({ cpu: 48, latency: 74, requestRate: 45 })}
      />
    );
    expect(screen.getByText(/0\/6 Luật Vi Phạm \(An toàn\)/i)).toBeInTheDocument();
    expect(screen.getByText(/0\.4400 \(HEALTHY\)/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('d2-toggle-all-btn'));
    expect(screen.getByText('44%')).toBeInTheDocument();
    expect(screen.getByText('28%')).toBeInTheDocument();
    expect(screen.getByText('31%')).toBeInTheDocument();

    // Once 65 r/s (> 60) causes heavy latency > 600ms (620ms), R2 fires cleanly even with CPU at 30%
    rerender(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        prediction={mockNormalPrediction}
        seriesSummaries={buildSummaries({ cpu: 30, latency: 620, requestRate: 65 })}
      />
    );
    expect(screen.getByText(/1\/6 Luật Vi Phạm/i)).toBeInTheDocument();
  });

  test('Rule R3 stays calm/green once RAM <= 85% and restarts/errors clear, even while OOM incident is still OPEN', () => {
    const buildSummaries = ({ ram, restarts = '0', latency = '13.0', err5xx = '0.0' }) => [
      { key: 'cpu', latest: '0.4', avg: '0.4', max: '0.8' },
      { key: 'ram', latest: String(ram), avg: String(ram), max: String(ram) },
      { key: 'disk', latest: '12.0', avg: '12.0', max: '12.0' },
      { key: 'latency', latest: String(latency), avg: String(latency), max: String(latency) },
      { key: 'request_rate', latest: '0.4', avg: '0.4', max: '0.6' },
      { key: 'http_5xx_rate', latest: String(err5xx), avg: String(err5xx), max: String(err5xx) },
      { key: 'pod_restart_count', latest: String(restarts), avg: String(restarts), max: String(restarts) },
      { key: 'replica_count', latest: '2', avg: '2', max: '2' },
    ];
    const openOomContext = {
      openServiceIncidentsCount: 1,
      totalServiceIncidentsCount: 1,
      isCircuitBreakerTripped: true,
      latestIncident: {
        id: 'inc-oom-open',
        root_cause: 'Tràn bộ nhớ RAM (OOMKilled exitCode 137)',
        severity: 'CRITICAL',
        status: 'OPEN',
        title: 'Tràn bộ nhớ RAM (OOMKilled exitCode 137) on testagent4-store-app',
      },
      latestRecommendation: { action: 'RESTART_POD', reasoning: 'OOMKilled exitCode 137' },
      recoveryStats: { totalActions: 1, succeededCount: 0, failedCount: 1, runningCount: 0, verifyingCount: 0, successRate: 0 },
      actionTimeline: [],
    };

    // Case 1: Active OOM restart stress (restarts=1) -> R3 MUST trigger
    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="testagent4-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ ram: '45.2', restarts: '1' })}
        pipelineContext={openOomContext}
      />
    );
    expect(screen.getByText(/1\/6 Luật Vi Phạm/i)).toBeInTheDocument();

    // Case 2: Live telemetry calm (RAM 46.5% <= 85%, restarts=0, lat=13ms, 5xx=0%) while incident still OPEN -> R3 turns safe!
    rerender(
      <AIPipelineFlowCanvas
        selectedService="testagent4-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ ram: '46.5', restarts: '0', latency: '13.0', err5xx: '0.0' })}
        pipelineContext={openOomContext}
      />
    );
    expect(screen.getByText(/0\/6 Luật Vi Phạm \(An toàn\)/i)).toBeInTheDocument();

    // Case 3: Real RAM spike (89.5% > 85%) -> R3 triggers even with 0 restarts
    rerender(
      <AIPipelineFlowCanvas
        selectedService="testagent4-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        seriesSummaries={buildSummaries({ ram: '89.5', restarts: '0' })}
        pipelineContext={openOomContext}
      />
    );
    expect(screen.getByText(/1\/6 Luật Vi Phạm/i)).toBeInTheDocument();
  });
});
