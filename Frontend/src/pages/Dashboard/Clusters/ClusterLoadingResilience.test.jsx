import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { DashboardProvider } from '../context/DashboardContext';
import { TopHeader } from '../../../components/dashboard/TopHeader';
import { ClustersPage } from './ClustersPage';
import { ToastProvider } from '../../../context/ToastContext';
import { AuthProvider } from '../../../context/AuthContext';
import { clusterService } from '../../../services/clusterService';
import * as apiClient from '../../../services/apiClient';

jest.mock('../../../services/apiClient', () => {
  const actual = jest.requireActual('../../../services/apiClient');
  return {
    ...actual,
    request: jest.fn(),
  };
});

const mockClusters = [
  {
    id: 'c-1111',
    name: 'Sang',
    environment_name: 'Production',
    environment_type: 'PRODUCTION',
    provider: 'MINIKUBE',
    agent_status: 'ONLINE',
    nodes_count: 2,
    pods_count: 28,
    status: 'CONNECTED',
  },
  {
    id: 'c-2222',
    name: 'server',
    environment_name: 'Production',
    environment_type: 'PRODUCTION',
    provider: 'MINIKUBE',
    agent_status: 'ONLINE',
    nodes_count: 1,
    pods_count: 9,
    status: 'CONNECTED',
  },
];

const wrapWithProviders = (ui) =>
  render(
    <ToastProvider>
      <AuthProvider>
        <DashboardProvider>{ui}</DashboardProvider>
      </AuthProvider>
    </ToastProvider>
  );

describe('Cluster Loading & Network Timeout Resilience', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    localStorage.setItem('selfheal_active_org_id', 'a1000000-0000-0000-0000-000000000001');
    localStorage.setItem('selfheal_active_org_name', 'SME Retail Enterprise');
    localStorage.setItem('selfheal_active_org_role', 'SME_OWNER');
  });

  test('apiClient.request aborts and flags isTimeout=true when timeoutMs expires', async () => {
    const actualApiClient = jest.requireActual('../../../services/apiClient');
    const origFetch = global.fetch;
    global.fetch = jest.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    try {
      await expect(
        actualApiClient.request('/organizations/a1000000-0000-0000-0000-000000000001/clusters', { timeoutMs: 25 })
      ).rejects.toMatchObject({
        name: 'TimeoutError',
        isTimeout: true,
      });
    } finally {
      global.fetch = origFetch;
    }
  });

  test('clusterService.getClustersByOrg throws on error and forwards 15s timeout', async () => {
    const err = new Error('Kết nối máy chủ quá thời gian chờ');
    err.isTimeout = true;
    apiClient.request.mockRejectedValueOnce(err);

    await expect(clusterService.getClustersByOrg('a1000000-0000-0000-0000-000000000001')).rejects.toThrow(
      'Kết nối máy chủ quá thời gian chờ'
    );
    expect(apiClient.request).toHaveBeenCalledWith(
      '/organizations/a1000000-0000-0000-0000-000000000001/clusters',
      expect.objectContaining({ timeoutMs: 15000 })
    );
  });

  test('DashboardContext + TopHeader preserves loaded clusters when subsequent reload times out', async () => {
    const getClustersSpy = jest
      .spyOn(clusterService, 'getClustersByOrg')
      .mockResolvedValueOnce(mockClusters)
      .mockRejectedValueOnce(Object.assign(new Error('Timeout'), { isTimeout: true }));

    wrapWithProviders(<TopHeader />);

    await waitFor(() => {
      expect(screen.getByText(/Production \/ Sang/i)).toBeInTheDocument();
    });

    const triggerBtn = screen.getByTitle('Chọn Môi Trường & Cụm Kubernetes');
    fireEvent.click(triggerBtn);
    expect(screen.getByText('2 Cụm')).toBeInTheDocument();

    const reloadBtn = screen.getByTitle('Tải lại danh sách cụm K8s');
    await act(async () => {
      fireEvent.click(reloadBtn);
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Mạng đang chập chờn — hiển thị danh sách gần nhất\./i)
      ).toBeInTheDocument();
    });

    expect(screen.getByText('2 Cụm')).toBeInTheDocument();
    expect(screen.getByText(/Production \/ Sang/i)).toBeInTheDocument();
    expect(localStorage.getItem('selfheal_active_cluster_id')).toBe('c-1111');
    getClustersSpy.mockRestore();
  });

  test('ClustersPage initial timeout renders retry error card instead of "Chưa có Cụm Kubernetes nào" and recovers on Retry', async () => {
    const timeoutErr = Object.assign(new Error('Timeout'), { isTimeout: true });
    const getClustersSpy = jest
      .spyOn(clusterService, 'getClustersByOrg')
      .mockRejectedValueOnce(timeoutErr) // DashboardProvider initial load
      .mockRejectedValueOnce(timeoutErr) // ClustersPage initial load
      .mockResolvedValue(mockClusters); // Subsequent retry / refresh calls

    wrapWithProviders(<ClustersPage />);

    await waitFor(() => {
      expect(
        screen.getAllByText(/Kết nối tải danh sách cụm quá thời gian chờ/i).length
      ).toBeGreaterThan(0);
    });

    expect(screen.queryByText('Chưa có Cụm Kubernetes nào được kết nối')).not.toBeInTheDocument();

    const retryButtons = screen.getAllByRole('button', { name: 'Thử lại' });
    await act(async () => {
      fireEvent.click(retryButtons[0]);
    });

    await waitFor(() => {
      expect(screen.getByText('Sang')).toBeInTheDocument();
      expect(screen.getByText('server')).toBeInTheDocument();
    });

    getClustersSpy.mockRestore();
  });
});
