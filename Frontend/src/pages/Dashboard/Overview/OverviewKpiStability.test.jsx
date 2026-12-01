import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { OverviewPage, areEntityListsEquivalent } from './index';
import { aiService } from '../../../services/aiService';
import { selfHealingService } from '../../../services/selfHealingService';
import dashboardStatisticsService from '../../../services/dashboardStatisticsService';
import { clusterService } from '../../../services/clusterService';
import { telemetryService } from '../../../services/telemetryService';

jest.mock('../../../components/dashboard/ai/AIPipelineFlowCanvas', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-ai-canvas" />,
}));

jest.mock('../../../services/aiService');
jest.mock('../../../services/selfHealingService');
jest.mock('../../../services/dashboardStatisticsService');
jest.mock('../../../services/clusterService');
jest.mock('../../../services/telemetryService');

const mockDashboardContextValue = {
  currentOrg: { id: 'org-101', name: 'Acme Test Corp', slug: 'acme-test' },
  currentEnv: {
    id: 'cls-01',
    clusterId: 'cls-01',
    name: 'Production / Sang',
    cluster: 'Sang',
    envName: 'Production',
    status: 'Ready',
    agentStatus: 'ONLINE',
  },
  setCurrentEnv: jest.fn(),
  envList: [],
  isAgentConnected: true,
  isAutoRefresh: false,
  lastUpdated: '02:00:00',
  isRefreshing: false,
  triggerRefresh: jest.fn(),
  pendingApprovalsCount: 0,
  onNavigate: jest.fn(),
};

jest.mock('../context/DashboardContext', () => ({
  useDashboard: () => mockDashboardContextValue,
}));

describe('Overview Cluster KPI Stability Guards', () => {
  let wsCallback = null;

  beforeEach(() => {
    jest.clearAllMocks();
    wsCallback = null;
    localStorage.removeItem('overview_kpi_collapsed');

    aiService.getWorkloads.mockResolvedValue(['ecommerce-store-app']);
    aiService.getPredictions.mockResolvedValue([]);
    aiService.getIncidents.mockResolvedValue([]);
    aiService.getIncidentDetail.mockResolvedValue(null);
    aiService.getRecommendations.mockResolvedValue([]);

    selfHealingService.getPolicies.mockResolvedValue([]);
    selfHealingService.getActions.mockResolvedValue([]);
    selfHealingService.getApprovals.mockResolvedValue([]);

    dashboardStatisticsService.getOverviewStats.mockResolvedValue({
      incidents: { active: 0 },
      remediations: { total: 0, success_rate: 0 },
      resource_usage: { avg_cpu_percent: 7.0, avg_ram_percent: 39.8, avg_disk_percent: 13 },
    });
    clusterService.getClusterDetail.mockResolvedValue({
      id: 'cls-01',
      nodes: [
        {
          id: 'n1',
          name: 'minikube',
          status: 'Ready',
          cpu_capacity_millicores: '4000',
          memory_capacity_bytes: String(Math.round(5.8 * 1024 * 1024 * 1024)),
          disk_capacity_bytes: String(Math.round(0.1 * 1024 * 1024 * 1024 * 1024)),
        },
      ],
      pods: [{ id: 'p1', name: 'ecommerce-store-app-1', status: 'Running', namespace: 'test-lab' }],
    });
    telemetryService.getNodeMetrics.mockResolvedValue({ items: [] });
    telemetryService.getClusterResourceTrend.mockResolvedValue({ sequence: [] });
    telemetryService.getLiveSummary.mockResolvedValue({
      latest_point: { cpu: 99.0, ram: 99.0, disk: 92.0, latency: 4165 },
      sequence: [],
    });
    telemetryService.getMetricsSequence.mockResolvedValue({ sequence: [] });
    telemetryService.subscribeWebSocket.mockImplementation((_svc, cb) => {
      wsCallback = cb;
      return jest.fn();
    });
  });

  test('prevents pod service metrics, cross-cluster node_metrics, and mismatched host RAM from corrupting cluster KPIs', async () => {
    render(<OverviewPage />);

    await waitFor(() => {
      expect(typeof wsCallback).toBe('function');
    });

    // 1. Send node_metrics from host OS (~21 GiB total, 8.35 GiB used = 39.8%) against 5.8 GiB K8s node
    act(() => {
      wsCallback({
        type: 'node_metrics',
        data: {
          cluster_id: 'cls-01',
          node_name: 'minikube',
          cpu_usage_percent: 7.2,
          cpu_cores: 4,
          ram_used_bytes: Math.round(8.35 * 1024 * 1024 * 1024),
          ram_total_bytes: Math.round(21.0 * 1024 * 1024 * 1024),
          disk_usage_percent: 13.0,
        },
      });
    });

    // 2. Send node_metrics from a DIFFERENT cluster -> must be ignored
    act(() => {
      wsCallback({
        type: 'node_metrics',
        data: {
          cluster_id: 'cls-OTHER',
          node_name: 'minikube-other',
          cpu_usage_percent: 95.0,
          cpu_cores: 8,
          ram_used_bytes: 7 * 1024 * 1024 * 1024,
          ram_total_bytes: 8 * 1024 * 1024 * 1024,
          disk_usage_percent: 90.0,
        },
      });
    });

    // 3. Send pod-level metrics with high latency/disk -> must NOT jump Agent latency (0ms) or Cluster disk (13%)
    act(() => {
      wsCallback({
        type: 'metrics',
        data: {
          service_id: 'ecommerce-store-app',
          latency: 4165,
          disk: 94.0,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText('7.2%')).toBeInTheDocument();
      expect(screen.getByText('39.8%')).toBeInTheDocument();
      expect(screen.getByText('13%')).toBeInTheDocument();
    });

    // RAM numerator must be scaled cleanly to cluster capacity (39.8% of 5.8 GiB = 2.31 GiB), never 8.35 / 5.8 GiB
    expect(screen.queryByText(/8\.35\s*\/\s*5\.8 GiB/)).not.toBeInTheDocument();
    expect(screen.getByText(/2\.31\s*\/\s*5\.8 GiB/)).toBeInTheDocument();
    // Agent card keeps 0ms instead of jumping to pod latency 4165ms
    expect(screen.queryByText(/4165ms/)).not.toBeInTheDocument();
    expect(screen.getByText(/0ms/)).toBeInTheDocument();
  });

  it('areEntityListsEquivalent detects healing_action transition from RUNNING to COMPLETED', () => {
    const running = [
      {
        id: 'act-1',
        execution_status: 'RUNNING',
        approval_status: 'APPROVED',
        completed_at: null,
        result: { agent_status: 'EXECUTING' },
        verification: null,
      },
    ];
    const completed = [
      {
        id: 'act-1',
        execution_status: 'COMPLETED',
        approval_status: 'APPROVED',
        completed_at: '2026-12-01T11:52:41.057Z',
        result: { agent_status: 'COMPLETED' },
        verification: { verification_result: true, verified_at: '2026-12-01T11:52:41.057Z' },
      },
    ];

    expect(areEntityListsEquivalent(running, [{ ...running[0] }])).toBe(true);
    expect(areEntityListsEquivalent(running, completed)).toBe(false);
    expect(
      areEntityListsEquivalent(completed, [
        { ...completed[0], verification: { verification_result: false, verified_at: '2026-12-01T11:53:00Z' } },
      ])
    ).toBe(false);
  });
});
