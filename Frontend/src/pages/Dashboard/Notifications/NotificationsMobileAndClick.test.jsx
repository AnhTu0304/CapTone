import React from 'react';
import fs from 'fs';
import path from 'path';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { TopHeader } from '../../../components/dashboard/TopHeader';
import { NotificationsPage } from './NotificationsPage';
import { PersonalNotificationsPage } from '../../Personal/PersonalNotificationsPage';
import { AdminNotificationButton } from '../../../components/admin/AdminNotificationButton';
import { personalPortalService } from '../../../services/personalPortalService';

const mockOnNavigate = jest.fn();
const mockToggleNotificationRead = jest.fn();
const mockMarkAllNotificationsRead = jest.fn();

let mockNotificationsList = [];
let mockUnreadCount = 0;

jest.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 'usr-1',
      email: 'owner@company.vn',
      full_name: 'Owner User',
      roles: ['SME_OWNER'],
      system_roles: [],
    },
    logout: jest.fn(),
    getInitials: () => 'OU',
    isAdmin: () => false,
    isSuperAdmin: () => false,
    isOwner: () => true,
  }),
}));

jest.mock('../context/DashboardContext', () => ({
  useDashboard: () => ({
    currentOrg: { id: 'org-1', name: 'CMUTPM3', role_in_org: 'SME_OWNER' },
    currentUserRole: 'SME_OWNER',
    orgList: [{ id: 'org-1', name: 'CMUTPM3', role_in_org: 'SME_OWNER' }],
    switchOrganization: jest.fn(),
    isLoadingOrgs: false,
    isSwitchingOrg: false,
    currentEnv: { id: 'env-1', name: 'TPM3-Cluster' },
    setCurrentEnv: jest.fn(),
    envList: [],
    isLoadingEnvs: false,
    fetchOrgEnvironmentsAndClusters: jest.fn(),
    isAgentConnected: true,
    setIsAgentConnected: jest.fn(),
    isAutoRefresh: false,
    setIsAutoRefresh: jest.fn(),
    isRefreshing: false,
    triggerRefresh: jest.fn(),
    notifications: mockNotificationsList,
    unreadNotifsCount: mockUnreadCount,
    markAllNotificationsRead: mockMarkAllNotificationsRead,
    toggleNotificationRead: mockToggleNotificationRead,
    isMobileNavOpen: false,
    setIsMobileNavOpen: jest.fn(),
    onNavigate: mockOnNavigate,
  }),
}));

jest.mock('../../../services/adminIncidentsService', () => ({
  __esModule: true,
  getAlertsOverview: jest.fn(() => Promise.resolve({ platformAlerts: [] })),
}));

jest.mock('../../../services/adminBroadcastService', () => ({
  __esModule: true,
  fetchAdminBroadcasts: jest.fn(() => Promise.resolve({ broadcasts: [] })),
}));

describe('Mobile Notification UI & Click Handling Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNotificationsList = [
      {
        id: 'notif-incident-1',
        type: 'INFRASTRUCTURE',
        severity: 'CRITICAL',
        title: '[INC-999] Pod payment-service bị CrashLoopBackOff',
        message: 'Container exit code 137 trên cluster prod.',
        desc: 'Container exit code 137 trên cluster prod.',
        timestamp: '28/11/2026 15:00:00',
        time: '28/11/2026 15:00:00',
        read: false,
        unread: true,
        incidentId: 'inc-999',
        actionPath: '/dashboard/incidents?incident=inc-999',
        actionText: 'Xem Sự Cố',
      },
      {
        id: 'notif-system-no-link',
        type: 'SYSTEM',
        severity: 'INFO',
        title: 'Cụm Kubernetes & Tác tử eBPF đang hoạt động',
        message: 'Tác tử đang gửi viễn trắc chu kỳ 3s.',
        desc: 'Tác tử đang gửi viễn trắc chu kỳ 3s.',
        timestamp: '28/11/2026 14:00:00',
        time: '28/11/2026 14:00:00',
        read: false,
        unread: true,
        link: null,
        actionPath: null,
      },
      {
        id: 'notif-invite-no-link',
        type: 'INVITATION',
        severity: 'INFO',
        title: 'Lời mời tham gia tổ chức SME Retail Enterprise',
        message: 'Bạn được mời làm DEVOPS.',
        desc: 'Bạn được mời làm DEVOPS.',
        timestamp: '28/11/2026 13:00:00',
        time: '28/11/2026 13:00:00',
        read: false,
        unread: true,
        link: null,
        actionPath: null,
      },
    ];
    mockUnreadCount = 3;
  });

  test('TopHeader bell popover uses responsive class, handles empty state, and routes ALL notification clicks (including ones without explicit link)', () => {
    const { container } = render(<TopHeader />);

    const bellBtn = screen.getByRole('button', { name: /Thông báo|Notifications/i });
    fireEvent.click(bellBtn);

    const popover = container.querySelector('.topheader-notif-popover');
    expect(popover).toBeInTheDocument();

    // Clicking notification without explicit link should mark read + navigate to /dashboard/notifications
    const systemItem = screen.getByText(/Cụm Kubernetes & Tác tử eBPF đang hoạt động/i);
    fireEvent.click(systemItem);
    expect(mockToggleNotificationRead).toHaveBeenCalledWith('notif-system-no-link', true);
    expect(mockOnNavigate).toHaveBeenCalledWith('/dashboard/notifications');

    // Re-open bell and click INVITATION without explicit link -> routes to /portal/companies
    jest.clearAllMocks();
    fireEvent.click(bellBtn);
    const inviteItem = screen.getByText(/Lời mời tham gia tổ chức SME Retail Enterprise/i);
    fireEvent.click(inviteItem);
    expect(mockToggleNotificationRead).toHaveBeenCalledWith('notif-invite-no-link', true);
    expect(mockOnNavigate).toHaveBeenCalledWith('/portal/companies');

    // Re-open bell with empty list shows friendly empty state inside popover
    mockNotificationsList = [];
    mockUnreadCount = 0;
    const emptyRender = render(<TopHeader />);
    const emptyBell = emptyRender.getAllByRole('button', { name: /Thông báo|Notifications/i }).slice(-1)[0];
    fireEvent.click(emptyBell);
    expect(emptyRender.container.querySelector('.topheader-notif-empty')).toBeInTheDocument();
  });

  test('NotificationsPage renders mobile layout classes, makes cards tappable, and prevents toggle-read bubbling', () => {
    const { container } = render(<NotificationsPage />);

    expect(container.querySelector('.notif-kpi-grid')).toBeInTheDocument();
    expect(container.querySelector('.notif-status-tabs')).toBeInTheDocument();

    const incidentCard = screen.getByTestId('notif-card-notif-incident-1');
    expect(incidentCard).toHaveClass('notif-item-card');
    expect(incidentCard.querySelector('.notif-item-content')).toBeInTheDocument();
    expect(incidentCard.querySelector('.notif-item-actions')).toBeInTheDocument();

    // Toggling read button must NOT trigger card navigation
    const toggleBtn = screen.getByTestId('btn-toggle-read-notif-incident-1');
    fireEvent.click(toggleBtn);
    expect(mockToggleNotificationRead).toHaveBeenCalledWith('notif-incident-1');
    expect(mockOnNavigate).not.toHaveBeenCalled();

    // Clicking the card body marks read & navigates to actionPath
    jest.clearAllMocks();
    fireEvent.click(incidentCard);
    expect(mockToggleNotificationRead).toHaveBeenCalledWith('notif-incident-1', true);
    expect(mockOnNavigate).toHaveBeenCalledWith('/dashboard/incidents?incident=inc-999');

    // Clicking a SYSTEM notification card without actionPath marks read and does not crash
    jest.clearAllMocks();
    const systemCard = screen.getByTestId('notif-card-notif-system-no-link');
    fireEvent.click(systemCard);
    expect(mockToggleNotificationRead).toHaveBeenCalledWith('notif-system-no-link', true);
  });

  test('PersonalNotificationsPage marks notification read when clicking invitation action or card', async () => {
    const spyFetch = jest.spyOn(personalPortalService, 'fetchNotifications').mockResolvedValue({
      items: [
        {
          id: 'p-inv-1',
          type: 'INVITATION',
          title: 'Lời mời tham gia SME Retail Enterprise',
          message: 'Bạn được mời vào tổ chức.',
          read: false,
          createdAt: '2026-11-28T13:00:00.000Z',
        },
      ],
    });
    const spyCompanies = jest.spyOn(personalPortalService, 'fetchMyCompanies').mockResolvedValue([]);
    const spyMarkRead = jest.spyOn(personalPortalService, 'markAsRead').mockResolvedValue([
      {
        id: 'p-inv-1',
        type: 'INVITATION',
        title: 'Lời mời tham gia SME Retail Enterprise',
        message: 'Bạn được mời vào tổ chức.',
        read: true,
        createdAt: '2026-11-28T13:00:00.000Z',
      },
    ]);

    const onPersonalNavigate = jest.fn();
    const { container } = render(<PersonalNotificationsPage onNavigate={onPersonalNavigate} />);

    await waitFor(() => {
      expect(screen.getByText(/Lời mời tham gia SME Retail Enterprise/i)).toBeInTheDocument();
    });

    const card = container.querySelector('.portal-notif-card');
    expect(card).toBeInTheDocument();

    fireEvent.click(card);
    await waitFor(() => {
      expect(spyMarkRead).toHaveBeenCalledWith('p-inv-1');
      expect(onPersonalNavigate).toHaveBeenCalledWith('/portal/companies');
    });

    spyFetch.mockRestore();
    spyCompanies.mockRestore();
    spyMarkRead.mockRestore();
  });

  test('AdminNotificationButton popover has responsive class and dashboard-tokens.css defines mobile notification rules', () => {
    const { container } = render(<AdminNotificationButton onNavigate={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Thông báo hệ thống quản trị/i }));
    expect(container.querySelector('.admin-notif-popover')).toBeInTheDocument();

    const css = fs.readFileSync(path.resolve(__dirname, '../../../styles/dashboard-tokens.css'), 'utf8');
    expect(css).toContain('.topheader-notif-popover');
    expect(css).toContain('.admin-notif-popover');
    expect(css).toContain('.notif-item-card');
    expect(css).toContain('.notif-item-actions');
    expect(css).toContain('.notif-kpi-grid');
    expect(css).toContain('.portal-notif-card');
  });
});
