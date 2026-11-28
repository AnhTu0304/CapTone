import React, { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useDashboard } from '../context/DashboardContext';
import {
  Bell,
  CheckCircle2,
  RefreshCw,
  Check,
  ArrowRight,
  Server,
  Zap,
  ShieldAlert,
  Cpu,
  Inbox
} from 'lucide-react';
import { NOTIFICATION_TYPES, NOTIFICATION_SEVERITIES } from '../../../mocks/notificationMockData';
import {
  resolveNotificationDestination,
  isNotificationUnread,
  formatNotificationTitle,
} from '../../../utils/notificationNav';

const EMPTY_NOTIFICATIONS = [];

export const NotificationsPage = () => {
  const { t } = useTranslation('dashAdmin');
  const dashboard = useDashboard();
  const isRefreshing = dashboard?.isRefreshing || false;
  const triggerRefresh = dashboard?.triggerRefresh || (() => {});
  const onNavigate = dashboard?.onNavigate;
  const notifications = dashboard?.notifications || EMPTY_NOTIFICATIONS;
  const toggleNotificationRead = dashboard?.toggleNotificationRead || (() => {});
  const markAllNotificationsRead = dashboard?.markAllNotificationsRead || (() => {});
  const unreadCount = dashboard?.unreadNotifsCount ?? notifications.filter((n) => isNotificationUnread(n)).length;

  // Filter States
  const [statusFilter, setStatusFilter] = useState('ALL'); // 'ALL' | 'UNREAD' | 'READ'
  const [typeFilter, setTypeFilter] = useState('ALL'); // 'ALL' | 'INFRASTRUCTURE' | 'SELF_HEALING' | 'SECURITY' | 'SYSTEM'
  const [pageSize, setPageSize] = useState(6);
  const [expandedNotifId, setExpandedNotifId] = useState(null);

  // Filter logic
  const filteredNotifications = useMemo(() => {
    return notifications.filter((n) => {
      const isRead = n.read ?? !n.unread;
      // Status filter
      if (statusFilter === 'UNREAD' && isRead) return false;
      if (statusFilter === 'READ' && !isRead) return false;

      // Type filter
      if (typeFilter !== 'ALL') {
        const itemType = n.type || n.category;
        if (itemType !== typeFilter) return false;
      }

      return true;
    });
  }, [notifications, statusFilter, typeFilter]);

  const visibleNotifications = useMemo(() => {
    return filteredNotifications.slice(0, pageSize);
  }, [filteredNotifications, pageSize]);

  const hasMore = pageSize < filteredNotifications.length;

  const handleLoadMore = () => {
    setPageSize((prev) => prev + 6);
  };

  const getSeverityBadge = (severity) => {
    switch (severity) {
      case NOTIFICATION_SEVERITIES.CRITICAL:
        return { bg: '#FEF2F2', text: '#DC2626', border: '#FECACA', label: t('notifications.severity.CRITICAL') };
      case NOTIFICATION_SEVERITIES.HIGH:
        return { bg: '#FFFBEB', text: '#D97706', border: '#FDE68A', label: t('notifications.severity.HIGH') };
      case NOTIFICATION_SEVERITIES.MEDIUM:
        return { bg: '#EFF6FF', text: '#2563EB', border: '#BFDBFE', label: t('notifications.severity.MEDIUM') };
      case NOTIFICATION_SEVERITIES.LOW:
        return { bg: '#ECFDF5', text: '#059669', border: '#A7F3D0', label: t('notifications.severity.LOW') };
      case NOTIFICATION_SEVERITIES.INFO:
      default:
        return { bg: '#F8FAFC', text: '#64748B', border: '#E2E8F0', label: t('notifications.severity.INFO') };
    }
  };

  const getTypeIcon = (type) => {
    switch (type) {
      case NOTIFICATION_TYPES.INFRASTRUCTURE:
        return <Server size={18} color="#2563EB" />;
      case NOTIFICATION_TYPES.SELF_HEALING:
        return <Zap size={18} color="#059669" />;
      case NOTIFICATION_TYPES.SECURITY:
        return <ShieldAlert size={18} color="#DC2626" />;
      case NOTIFICATION_TYPES.SYSTEM:
      default:
        return <Cpu size={18} color="#64748B" />;
    }
  };

  return (
    <div className="dashboard-notifications-page" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '12px',
              backgroundColor: '#ECFDF5',
              border: '1px solid #A7F3D0',
              boxShadow: '0 2px 8px rgba(16, 185, 129, 0.12)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Bell size={19} color="#059669" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h1 style={{ fontSize: '1.35rem', fontWeight: 800, color: '#0F172A', letterSpacing: '-0.02em', margin: 0 }}>
                {t('notifications.title')}
              </h1>
              {unreadCount > 0 && (
                <span
                  data-testid="header-unread-badge"
                  style={{
                    fontSize: '0.68rem',
                    fontWeight: 700,
                    padding: '2px 9px',
                    borderRadius: '999px',
                    backgroundColor: '#FEF2F2',
                    color: '#DC2626',
                    border: '1px solid #FECACA',
                  }}
                >
                  {t('notifications.unreadBadge', { count: unreadCount })}
                </span>
              )}
            </div>
            <p style={{ fontSize: '0.8rem', color: '#64748B', margin: '2px 0 0 0' }}>
              {t('notifications.subtitle')}
            </p>
          </div>
        </div>

        <div className="notif-header-actions" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={triggerRefresh}
            style={{
              height: '34px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0 12px',
              backgroundColor: '#FFFFFF',
              border: '1px solid rgba(203, 213, 225, 0.9)',
              borderRadius: '10px',
              boxShadow: '0 2px 6px rgba(15, 23, 42, 0.04)',
              fontSize: '0.8rem',
              fontWeight: 600,
              cursor: 'pointer',
              color: '#334155',
            }}
          >
            <RefreshCw size={14} className={isRefreshing ? 'animate-spin' : ''} />
            <span>{t('notifications.refreshBtn')}</span>
          </button>

          <button
            type="button"
            data-testid="btn-mark-all-read"
            onClick={markAllNotificationsRead}
            disabled={unreadCount === 0}
            style={{
              height: '34px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0 14px',
              backgroundColor: unreadCount > 0 ? '#ECFDF5' : '#F8FAFC',
              border: unreadCount > 0 ? '1px solid #A7F3D0' : '1px solid #E2E8F0',
              borderRadius: '10px',
              color: unreadCount > 0 ? '#047857' : '#94A3B8',
              fontSize: '0.8rem',
              fontWeight: 700,
              cursor: unreadCount > 0 ? 'pointer' : 'not-allowed',
              transition: 'all 0.15s ease',
            }}
          >
            <Check size={14} />
            <span>{t('notifications.markAllReadBtn')}</span>
          </button>
        </div>
      </div>

      {/* Hàng 3 Thẻ KPI Tóm Tắt Thông Báo */}
      <div className="dash-grid-3 notif-kpi-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '12px' }}>
        <div style={{ backgroundColor: '#FFFFFF', border: '1px solid rgba(226, 232, 240, 0.95)', borderTop: '2.5px solid #059669', borderRadius: '12px', padding: '11px 14px', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.04)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748B', letterSpacing: '0.02em' }}>
              {t('notifications.kpis.totalLabel')}
            </span>
            <Bell size={14} color="#059669" />
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '4px' }}>
            <span style={{ fontSize: '1.3rem', fontWeight: 800, fontFamily: 'var(--font-mono)', color: '#0F172A' }}>{notifications.length}</span>
            <span style={{ fontSize: '0.7rem', color: '#64748B' }}>{t('notifications.kpis.totalSub')}</span>
          </div>
        </div>

        <div style={{ backgroundColor: '#FFFFFF', border: '1px solid rgba(226, 232, 240, 0.95)', borderTop: `2.5px solid ${unreadCount > 0 ? '#EF4444' : '#10B981'}`, borderRadius: '12px', padding: '11px 14px', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.04)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748B', letterSpacing: '0.02em' }}>
              {t('notifications.kpis.unreadLabel')}
            </span>
            <Inbox size={14} color={unreadCount > 0 ? '#EF4444' : '#10B981'} />
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '4px' }}>
            <span style={{ fontSize: '1.3rem', fontWeight: 800, fontFamily: 'var(--font-mono)', color: unreadCount > 0 ? '#DC2626' : '#059669' }}>{unreadCount}</span>
            <span style={{ fontSize: '0.7rem', color: unreadCount > 0 ? '#DC2626' : '#059669', fontWeight: 600 }}>
              {unreadCount > 0 ? t('notifications.kpis.unreadNeedAction') : t('notifications.kpis.unreadAllRead')}
            </span>
          </div>
        </div>

        <div style={{ backgroundColor: '#FFFFFF', border: '1px solid rgba(226, 232, 240, 0.95)', borderTop: '2.5px solid #3B82F6', borderRadius: '12px', padding: '11px 14px', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.04)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748B', letterSpacing: '0.02em' }}>
              {t('notifications.kpis.readLabel')}
            </span>
            <Check size={14} color="#3B82F6" />
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '4px' }}>
            <span style={{ fontSize: '1.3rem', fontWeight: 800, fontFamily: 'var(--font-mono)', color: '#0F172A' }}>{Math.max(0, notifications.length - unreadCount)}</span>
            <span style={{ fontSize: '0.7rem', color: '#64748B' }}>{t('notifications.kpis.readSub')}</span>
          </div>
        </div>
      </div>

      {/* Filter Controls Row */}
      <div
        className="dash-card notif-filter-bar"
        style={{
          padding: '12px 16px',
          backgroundColor: '#FFFFFF',
          border: '1px solid #E2E8F0',
          borderRadius: '14px',
          boxShadow: '0 4px 16px rgba(15, 23, 42, 0.04)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        {/* Status Tabs: All, Unread, Read */}
        <div className="notif-status-filter-group" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase' }}>
            {t('notifications.filters.statusLabel')}
          </span>
          <div className="notif-status-tabs" style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '3px', padding: '3px', backgroundColor: '#F1F5F9', border: '1px solid #E2E8F0', borderRadius: '10px' }}>
            {[
              { key: 'ALL', label: t('notifications.filters.statusAll') },
              { key: 'UNREAD', label: t('notifications.filters.statusUnread', { count: unreadCount }) },
              { key: 'READ', label: t('notifications.filters.statusRead') },
            ].map((tab) => (
              <button
                key={tab.key}
                data-testid={`filter-status-${tab.key}`}
                type="button"
                onClick={() => setStatusFilter(tab.key)}
                style={{
                  height: '28px',
                  padding: '0 12px',
                  borderRadius: '7px',
                  border: 'none',
                  backgroundColor: statusFilter === tab.key ? '#FFFFFF' : 'transparent',
                  color: statusFilter === tab.key ? '#047857' : '#64748B',
                  boxShadow: statusFilter === tab.key ? '0 1px 3px rgba(15, 23, 42, 0.08)' : 'none',
                  fontSize: '0.75rem',
                  fontWeight: statusFilter === tab.key ? 700 : 600,
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Type Category Filter Chips */}
        <div className="notif-type-chips" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase' }}>
            {t('notifications.filters.typeLabel')}
          </span>
          {[
            { key: 'ALL', label: t('notifications.filters.typeAll') },
            { key: NOTIFICATION_TYPES.INFRASTRUCTURE, label: t('notifications.filters.typeInfra') },
            { key: NOTIFICATION_TYPES.SELF_HEALING, label: t('notifications.filters.typeHealing') },
            { key: NOTIFICATION_TYPES.SECURITY, label: t('notifications.filters.typeSecurity') },
            { key: NOTIFICATION_TYPES.SYSTEM, label: t('notifications.filters.typeSystem') },
          ].map((typeChip) => (
            <button
              key={typeChip.key}
              data-testid={`filter-type-${typeChip.key}`}
              type="button"
              onClick={() => setTypeFilter(typeChip.key)}
              style={{
                height: '30px',
                padding: '0 11px',
                borderRadius: '9px',
                border: typeFilter === typeChip.key ? '1px solid #A7F3D0' : '1px solid #E2E8F0',
                backgroundColor: typeFilter === typeChip.key ? '#ECFDF5' : '#FFFFFF',
                color: typeFilter === typeChip.key ? '#047857' : '#475569',
                fontSize: '0.74rem',
                fontWeight: typeFilter === typeChip.key ? 700 : 600,
                cursor: 'pointer',
              }}
            >
              {typeChip.label}
            </button>
          ))}
        </div>
      </div>

      {/* Notifications List */}
      <div
        className="dash-card"
        style={{
          padding: '0',
          overflow: 'hidden',
          backgroundColor: '#FFFFFF',
          border: '1px solid #E2E8F0',
          borderRadius: '14px',
          boxShadow: '0 4px 16px rgba(15, 23, 42, 0.04)',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {visibleNotifications.length === 0 ? (
            <div
              style={{
                padding: '60px 20px',
                textAlign: 'center',
                color: 'var(--dash-text-muted)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '12px',
              }}
            >
              <Inbox size={40} strokeWidth={1.5} color="var(--dash-text-muted)" />
              <div style={{ fontWeight: 600, fontSize: '0.9375rem', color: 'var(--dash-text-secondary)' }}>
                {t('notifications.empty.title')}
              </div>
              <p style={{ fontSize: '0.8125rem', margin: 0, maxWidth: '360px' }}>
                {statusFilter === 'UNREAD'
                  ? t('notifications.empty.unreadDesc')
                  : t('notifications.empty.defaultDesc')}
              </p>
            </div>
          ) : (
            visibleNotifications.map((n) => {
              const isRead = !isNotificationUnread(n);
              const severityMeta = getSeverityBadge(n.severity);
              const typeIcon = getTypeIcon(n.type || n.category);
              const destination = resolveNotificationDestination(n, null);
              const isExpanded = expandedNotifId === n.id;

              const handleCardClick = () => {
                if (!isRead) toggleNotificationRead(n.id, true);
                if (destination && onNavigate) {
                  onNavigate(destination);
                } else {
                  setExpandedNotifId((prev) => (prev === n.id ? null : n.id));
                }
              };

              return (
                <div
                  key={n.id}
                  data-testid={`notif-card-${n.id}`}
                  className="notif-item-card"
                  role="button"
                  tabIndex={0}
                  onClick={handleCardClick}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleCardClick();
                    }
                  }}
                  style={{
                    padding: '20px 24px',
                    borderBottom: '1px solid var(--dash-border)',
                    backgroundColor: isRead
                      ? '#FFFFFF'
                      : n.severity === 'CRITICAL'
                      ? 'rgba(220, 38, 38, 0.05)'
                      : 'rgba(5, 150, 105, 0.03)',
                    borderLeft: !isRead && n.severity === 'CRITICAL' ? '4px solid #DC2626' : '4px solid transparent',
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: '16px',
                    cursor: 'pointer',
                    transition: 'background-color 0.15s ease',
                  }}
                >
                  {/* Left: Icon, Details, Tags */}
                  <div className="notif-item-content" style={{ display: 'flex', alignItems: 'flex-start', gap: '16px', flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        width: '40px',
                        height: '40px',
                        borderRadius: 'var(--dash-radius-md)',
                        backgroundColor: isRead ? '#F8FAFC' : '#ECFDF5',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        border: '1px solid var(--dash-border)',
                      }}
                    >
                      {typeIcon}
                    </div>

                    <div className="notif-item-text" style={{ flex: 1, minWidth: 0 }}>
                      {/* Top Meta: Type, Severity, Time, Unread Indicator */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
                        <span
                          style={{
                            fontSize: '0.625rem',
                            fontWeight: 800,
                            padding: '2px 6px',
                            borderRadius: '4px',
                            backgroundColor: '#F1F5F9',
                            color: '#475569',
                            border: '1px solid #CBD5E1',
                            fontFamily: 'var(--font-mono)',
                          }}
                        >
                          {n.type || n.category || 'SYSTEM'}
                        </span>

                        {n.severity && (
                          <span
                            style={{
                              fontSize: '0.625rem',
                              fontWeight: 700,
                              padding: '2px 6px',
                              borderRadius: '4px',
                              backgroundColor: severityMeta.bg,
                              color: severityMeta.text,
                              border: `1px solid ${severityMeta.border}`,
                            }}
                          >
                            {severityMeta.label}
                          </span>
                        )}

                        <span style={{ fontSize: '0.75rem', color: 'var(--dash-text-muted)' }}>
                          {n.timestamp || n.time}
                        </span>

                        {!isRead && (
                          <span
                            style={{
                              width: '7px',
                              height: '7px',
                              borderRadius: '50%',
                              backgroundColor: 'var(--dash-primary)',
                              display: 'inline-block',
                            }}
                            title={t('notifications.item.unreadDotTitle')}
                          />
                        )}
                      </div>

                      {/* Title */}
                      <h4
                        style={{
                          fontSize: '0.9375rem',
                          fontWeight: isRead ? 600 : 700,
                          color: 'var(--dash-text-primary)',
                          margin: '0 0 4px 0',
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {formatNotificationTitle(n.title)}
                      </h4>

                      {/* Message Body */}
                      <p
                        style={{
                          fontSize: '0.8125rem',
                          color: 'var(--dash-text-secondary)',
                          margin: '0 0 8px 0',
                          lineHeight: 1.5,
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {n.message || n.desc}
                      </p>

                      {/* Metadata Chips if available */}
                      {(n.metadata || isExpanded) && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          {n.metadata?.cluster && (
                            <span style={{ fontSize: '0.6875rem', color: 'var(--dash-text-muted)', fontFamily: 'var(--font-mono)', backgroundColor: 'var(--dash-bg-canvas)', padding: '2px 6px', borderRadius: '4px' }}>
                              {t('notifications.item.clusterMeta', { cluster: n.metadata.cluster })}
                            </span>
                          )}
                          {n.metadata?.resource && (
                            <span style={{ fontSize: '0.6875rem', color: 'var(--dash-text-muted)', fontFamily: 'var(--font-mono)', backgroundColor: 'var(--dash-bg-canvas)', padding: '2px 6px', borderRadius: '4px' }}>
                              {t('notifications.item.resourceMeta', { resource: n.metadata.resource })}
                            </span>
                          )}
                          {n.metadata?.mttr && (
                            <span style={{ fontSize: '0.6875rem', color: '#059669', fontWeight: 600, backgroundColor: '#ECFDF5', padding: '2px 6px', borderRadius: '4px' }}>
                              {t('notifications.item.mttrMeta', { mttr: n.metadata.mttr })}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right Actions: Deep-link and Read toggle */}
                  <div className="notif-item-actions" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                    {destination && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!isRead) toggleNotificationRead(n.id, true);
                          if (onNavigate) onNavigate(destination);
                        }}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          padding: '6px 12px',
                          backgroundColor: '#FFFFFF',
                          border: '1px solid var(--dash-border)',
                          borderRadius: 'var(--dash-radius-md)',
                          fontSize: '0.75rem',
                          fontWeight: 700,
                          color: 'var(--dash-primary)',
                          cursor: 'pointer',
                        }}
                      >
                        <span>{n.actionText || t('notifications.item.detailsBtn')}</span>
                        <ArrowRight size={12} />
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid={`btn-toggle-read-${n.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleNotificationRead(n.id);
                      }}
                      title={
                        isRead
                          ? t('notifications.item.markUnreadTitle')
                          : t('notifications.item.markReadTitle')
                      }
                      aria-label={
                        isRead
                          ? t('notifications.item.markUnreadTitle')
                          : t('notifications.item.markReadTitle')
                      }
                      style={{
                        minWidth: '34px',
                        minHeight: '34px',
                        padding: '6px',
                        background: 'none',
                        border: 'none',
                        color: isRead ? 'var(--dash-text-muted)' : 'var(--dash-primary)',
                        cursor: 'pointer',
                        borderRadius: 'var(--dash-radius-sm)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <CheckCircle2 size={18} />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Load More Pagination */}
        {hasMore && (
          <div style={{ padding: '16px', textAlign: 'center', borderTop: '1px solid var(--dash-border)', backgroundColor: 'var(--dash-bg-canvas)' }}>
            <button
              type="button"
              onClick={handleLoadMore}
              style={{
                padding: '8px 20px',
                backgroundColor: '#FFFFFF',
                border: '1px solid var(--dash-border)',
                borderRadius: 'var(--dash-radius-md)',
                color: 'var(--dash-text-primary)',
                fontSize: '0.8125rem',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'all 0.15s ease',
              }}
            >
              {t('notifications.loadMore', { count: filteredNotifications.length - pageSize })}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default NotificationsPage;
