import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import AIPipelineFlowCanvas from './AIPipelineFlowCanvas';

let mockObservedWidth = 390;
let mockObservedHeight = 844;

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
  mockObservedWidth = 390;
  mockObservedHeight = 844;
});

describe('AIPipelineFlowCanvas Mobile Vertical Flow Mode', () => {
  test('renders vertical mobile flow on <= 860px viewport with Diagram 1 stages, Rule Engine, and expanders', () => {
    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-api"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
      />
    );

    const mobileContainer = screen.getByTestId('ai-pipeline-mobile-vertical');
    expect(mobileContainer).toBeInTheDocument();

    expect(screen.getByText(/01\s*•\s*VIỄN TRẮC/i)).toBeInTheDocument();
    expect(screen.getByText(/02\s*•\s*DỰ BÁO CHUỖI THỜI GIAN/i)).toBeInTheDocument();
    expect(screen.getByText(/04\s*•\s*ĐA TÁC TỬ RCA/i)).toBeInTheDocument();
    expect(screen.getByText(/05\s*•\s*POLICY ENGINE/i)).toBeInTheDocument();
    expect(screen.getByText(/07\s*•\s*HẬU KIỂM/i)).toBeInTheDocument();
    expect(screen.getByText(/Rule Engine — 6 Luật Ngưỡng Tĩnh/i)).toBeInTheDocument();

    // Expand 8 telemetry metrics accordion
    const telemetryToggle = screen.getByTestId('mobile-toggle-telemetry');
    fireEvent.click(telemetryToggle);
    expect(screen.getByText('CPU (%)')).toBeInTheDocument();
  });

  test('keeps edge-hitl-verify inactive while HITL approvals are pending and activates only when approved/executing', () => {
    mockObservedWidth = 1440;
    mockObservedHeight = 900;

    const { rerender } = render(
      <AIPipelineFlowCanvas
        selectedService="testagent4-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        pipelineContext={{
          pendingServiceApprovalsCount: 19,
          isHitlApprovedActive: false,
          openServiceIncidentsCount: 1,
          recoveryStats: { totalActions: 100, succeededCount: 55, failedCount: 36, verifyingCount: 0, runningCount: 0 },
        }}
      />
    );

    expect(screen.getByTestId('edge-branch-verify-summary')).toHaveAttribute('data-active', 'false');
    fireEvent.click(screen.getByRole('button', { name: /Mở rộng tất cả/i }));
    expect(screen.getByTestId('edge-hitl-verify')).toHaveAttribute('data-active', 'false');

    rerender(
      <AIPipelineFlowCanvas
        selectedService="testagent4-store-app"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
        pipelineContext={{
          pendingServiceApprovalsCount: 0,
          isHitlApprovedActive: true,
          openServiceIncidentsCount: 1,
          recoveryStats: { totalActions: 100, succeededCount: 55, failedCount: 36, verifyingCount: 1, runningCount: 0 },
        }}
      />
    );

    expect(screen.getByTestId('edge-hitl-verify')).toHaveAttribute('data-active', 'true');
  });

  test('supports Diagram 2 vertical stages and switching to horizontal canvas on mobile', () => {
    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-api"
        isAgentConnected={true}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={2}
      />
    );

    expect(screen.getByTestId('ai-pipeline-mobile-vertical')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mobile-switch-diagram-2'));
    expect(screen.getByText(/00\s*•\s*DỊCH VỤ MỤC TIÊU/i)).toBeInTheDocument();
    expect(screen.getByText(/04A\s*•\s*4 TÁC TỬ NGỮ CẢNH/i)).toBeInTheDocument();
    expect(screen.getByText(/04B\s*•\s*16 NGUYÊN NHÂN GỐC/i)).toBeInTheDocument();
    expect(screen.getByText(/06A\s*•\s*10 HÀNH ĐỘNG KHẮC PHỤC/i)).toBeInTheDocument();

    // Toggle back to horizontal canvas view
    fireEvent.click(screen.getByTestId('toggle-mobile-layout-mode'));
    expect(screen.queryByTestId('ai-pipeline-mobile-vertical')).not.toBeInTheDocument();
    expect(screen.getByTestId('branched-pipeline-section')).toBeInTheDocument();

    // Toggle back to mobile vertical flow
    fireEvent.click(screen.getByTestId('toggle-mobile-layout-mode'));
    expect(screen.getByTestId('ai-pipeline-mobile-vertical')).toBeInTheDocument();
  });

  test('detects mobile vertical mode even when initial ResizeObserver height is 0 (height: auto wrapper)', () => {
    mockObservedWidth = 390;
    mockObservedHeight = 0;

    render(
      <AIPipelineFlowCanvas
        selectedService="ecommerce-api"
        isAgentConnected={false}
        isFullScreen={true}
        showExtendedPipeline={true}
        defaultViewMode="gru"
        podCount={0}
      />
    );

    expect(screen.getByTestId('ai-pipeline-mobile-vertical')).toBeInTheDocument();
  });
});
