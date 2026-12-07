import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ApprovalsPage } from './ApprovalsPage';
import { selfHealingService } from '../../../services/selfHealingService';
import telemetryService from '../../../services/telemetryService';

const mockUseDashboardValue = {
  currentOrg: { id: 'org-1', name: 'Test Org' },
  currentEnv: { id: 'cluster-1', cluster: 'fyuyu', clusterId: 'cluster-1', clusterName: 'fyuyu' },
  setCurrentEnv: jest.fn(),
  envList: [
    { id: 'cluster-1', name: 'fyuyu', cluster: 'fyuyu' },
    { id: 'cluster-2', name: 'test-ai', cluster: 'test-ai' },
  ],
  isRefreshing: false,
  triggerRefresh: jest.fn(),
  selectedCluster: { id: 'cluster-1', name: 'fyuyu' },
};

jest.mock('../context/DashboardContext', () => ({
  useDashboard: () => mockUseDashboardValue,
}));

const mockToast = {
  success: jest.fn(),
  warning: jest.fn(),
};

jest.mock('../../../context/ToastContext', () => ({
  useToast: () => mockToast,
}));

jest.mock('../../../hooks/usePermissions', () => ({
  PERMISSIONS: { HITL_APPROVE: 'HITL_APPROVE' },
  usePermissions: () => ({
    can: () => true,
  }),
}));

jest.mock('../../../services/selfHealingService', () => ({
  selfHealingService: {
    getApprovals: jest.fn(),
    approveAction: jest.fn(),
    rejectAction: jest.fn(),
    resendNotification: jest.fn(),
  },
}));

jest.mock('../../../services/podService', () => ({
  podService: {
    getPodsByCluster: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../../../services/telemetryService', () => ({
  __esModule: true,
  default: {
    subscribeWebSocket: jest.fn(),
  },
}));

jest.mock('../Incidents/RootCauseModal', () => () => null);

describe('ApprovalsPage Cluster Filter', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    selfHealingService.getApprovals.mockResolvedValue({ items: [], total: 0 });
    telemetryService.subscribeWebSocket.mockImplementation(() => jest.fn());
  });

  it('displays "Tất cả các cụm" without "(Toàn tổ chức)" in the cluster filter select', async () => {
    render(<ApprovalsPage />);

    const select = screen.getByTitle('Lọc yêu cầu phê duyệt theo Cụm Kubernetes');
    expect(select).toBeInTheDocument();

    expect(screen.getByRole('option', { name: 'Tất cả các cụm' })).toBeInTheDocument();
    expect(screen.queryByText(/Toàn tổ chức/i)).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Cụm đang xem: fyuyu' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Cụm: test-ai' })).toBeInTheDocument();

    await waitFor(() => {
      expect(selfHealingService.getApprovals).toHaveBeenCalledWith(
        expect.objectContaining({
          organization_id: 'org-1',
          cluster_id: 'all',
          status: 'PENDING',
        })
      );
    });
  });

  it('updates getApprovals query when selecting a specific cluster filter', async () => {
    render(<ApprovalsPage />);

    const select = screen.getByTitle('Lọc yêu cầu phê duyệt theo Cụm Kubernetes');
    fireEvent.change(select, { target: { value: 'cluster-2' } });

    await waitFor(() => {
      expect(selfHealingService.getApprovals).toHaveBeenCalledWith(
        expect.objectContaining({
          organization_id: 'org-1',
          cluster_id: 'cluster-2',
        })
      );
    });
  });

  it('displays Replace Pod badge even when ai_reasoning mentions RESTART_POD escalation', async () => {
    selfHealingService.getApprovals.mockResolvedValue({
      items: [
        {
          id: '011a5c64-149d-49b0-a979-11bfa5f26619',
          healing_action_id: 'ca8196c9-2859-46e8-b376-8e6300b65031',
          target_name: 'testagent4-store-app',
          action_code: 'REPLACE_POD',
          policy_name: 'POL-REPLACE-UNSTABLE-POD',
          incident_title: 'Container memory exhausted on testagent4-store-app',
          ai_reasoning: 'Hành động RESTART_POD ở Cấp 1 có kết quả hậu kiểm là FAILED; leo thang lên Cấp 2: REPLACE_POD (tạo container mới tinh)',
          confidence_score: 0.3,
          risk_level: 'LOW',
          requested_at: new Date().toISOString(),
        },
      ],
      total: 1,
    });

    render(<ApprovalsPage />);

    expect(await screen.findByText('Thay thế Pod (Replace Pod)')).toBeInTheDocument();
    expect(screen.queryByText('Khởi động lại Pod (Restart Pod)')).not.toBeInTheDocument();
  });

  it('reverts optimistic approved status and shows warning/error when approveAction fails', async () => {
    selfHealingService.getApprovals.mockResolvedValue({
      items: [
        {
          id: 'ap-err-1',
          healing_action_id: 'ha-err-1',
          target_name: 'testagent4-store-app',
          action_code: 'REPLACE_POD',
          policy_name: 'POL-REPLACE-UNSTABLE-POD',
          incident_title: 'Container memory exhausted on testagent4-store-app',
          ai_reasoning: 'Leo thang REPLACE_POD',
          confidence_score: 0.75,
          risk_level: 'HIGH',
          requested_at: new Date().toISOString(),
        },
      ],
      total: 1,
    });
    selfHealingService.approveAction.mockRejectedValue(
      new Error('Hành động đã ở trạng thái (PENDING/CANCELLED), không thể phê duyệt lại')
    );

    render(<ApprovalsPage />);

    const approveBtn = await screen.findByRole('button', { name: /Phê Duyệt Ngay/i });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(mockToast.warning).toHaveBeenCalledWith(
        'Hành động đã ở trạng thái (PENDING/CANCELLED), không thể phê duyệt lại',
        'HITL Phê Duyệt'
      );
    });
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(screen.queryByText(/ĐÃ PHÊ DUYỆT & ĐANG THỰC THI/i)).not.toBeInTheDocument();
  });
});
