import React, { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Building2,
  CheckCircle2,
  Bell,
  ArrowRight,
  Shield,
  Activity,
  AlertCircle,
  RefreshCw,
  Plus,
  Loader2,
} from 'lucide-react';
import { personalPortalService } from '../../services/personalPortalService';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import multiTabSync, { SYNC_EVENTS } from '../../services/multiTabSync';

export const PersonalDashboardPage = ({ onNavigate }) => {
  const { t } = useTranslation('portal');
  const { user, isViewer, isOwner, isSuperAdmin } = useAuth?.() || {};
  const toast = useToast?.() || {};
  const [isLoading, setIsLoading] = useState(true);
  const [apiError, setApiError] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [invitations, setInvitations] = useState([]);
  const [processingInvite, setProcessingInvite] = useState(null);
  const [activeRightTab, setActiveRightTab] = useState('notifications');
  const [summary, setSummary] = useState({
    totalCompanies: 0,
    activeCompanies: 0,
    unreadNotifs: 0,
    pendingInvitations: 0,
    recentCompany: null,
    recentActivities: [],
  });

  const loadDashboardData = useCallback(async () => {
    setIsLoading(true);
    setApiError(null);
    try {
      const data = await personalPortalService.fetchDashboardSummary();
      setCompanies(data.companies || []);
      setInvitations(data.invitations || []);
      setSummary(
        data.summary || {
          totalCompanies: 0,
          activeCompanies: 0,
          unreadNotifs: 0,
          pendingInvitations: 0,
          recentCompany: null,
          recentActivities: [],
        }
      );
    } catch (err) {
      console.error('[PersonalDashboardPage] Lỗi tải dữ liệu dashboard:', err);
      setApiError(err.message || t('dashboard.errors.loadFailedFallback'));
      setCompanies([]);
      setInvitations([]);
      setSummary({
        totalCompanies: 0,
        activeCompanies: 0,
        unreadNotifs: 0,
        pendingInvitations: 0,
        recentCompany: null,
        recentActivities: [],
      });
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadDashboardData();
    const unsub = multiTabSync.subscribe(SYNC_EVENTS.ORG_SWITCHED, () => {
      loadDashboardData();
    });
    return () => {
      unsub();
    };
  }, [loadDashboardData]);

  const handleEnterCompany = (company) => {
    if (!company || !company.id) return;
    localStorage.setItem('selfheal_active_org_id', company.id);
    localStorage.setItem('selfheal_active_org_name', company.name);
    localStorage.setItem('selfheal_active_org_role', company.role || 'SME_OWNER');
    if (onNavigate) {
      onNavigate('/dashboard');
    }
  };

  const handleAcceptInvite = async (invId) => {
    if (processingInvite) return;
    setProcessingInvite({ id: invId, action: 'accept' });
    try {
      const targetInv = invitations.find((i) => i.id === invId);
      if (targetInv && targetInv.organizationId) {
        await personalPortalService.acceptBackendInvitation(invId, targetInv.organizationId);
      } else {
        personalPortalService.respondInvitation(invId, true);
      }
      await loadDashboardData();
      if (toast?.success) {
        toast.success('Đã chấp nhận lời mời tham gia tổ chức');
      }
    } catch (e) {
      const msg = e?.data?.message || e?.message || t('dashboard.errors.acceptInviteFailed');
      if (toast?.error) {
        toast.error(msg);
      } else {
        alert(msg);
      }
      await loadDashboardData().catch(() => {});
    } finally {
      setProcessingInvite(null);
    }
  };

  const handleRejectInvite = async (invId) => {
    if (processingInvite) return;
    setProcessingInvite({ id: invId, action: 'reject' });
    try {
      const targetInv = invitations.find((i) => i.id === invId);
      if (targetInv && targetInv.organizationId) {
        await personalPortalService.declineBackendInvitation(invId, targetInv.organizationId);
      } else {
        personalPortalService.respondInvitation(invId, false);
      }
      await loadDashboardData();
      if (toast?.warning) {
        toast.warning('Đã từ chối lời mời tham gia tổ chức');
      }
    } catch (e) {
      const msg = e?.data?.message || e?.message || t('dashboard.errors.rejectInviteFailed');
      if (toast?.error) {
        toast.error(msg);
      } else {
        alert(msg);
      }
      await loadDashboardData().catch(() => {});
    } finally {
      setProcessingInvite(null);
    }
  };

  const canCreateCompany =
    isSuperAdmin || isOwner || !isViewer || !user?.roles?.includes('VIEWER');

  const pendingInvites = invitations.filter((i) => i.status === 'PENDING');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
      {/* Error Banner (if API or database error) */}
      {apiError && (
        <div
          style={{
            backgroundColor: '#FEF2F2',
            border: '1px solid #FECACA',
            borderRadius: '12px',
            padding: '16px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <AlertCircle size={20} color="#DC2626" />
            <div>
              <div style={{ fontSize: '0.875rem', fontWeight: 700, color: '#991B1B' }}>
                {t('dashboard.errorBanner.title')}
              </div>
              <div style={{ fontSize: '0.78125rem', color: '#B91C1C', marginTop: '2px' }}>
                {apiError}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={loadDashboardData}
            style={{
              padding: '6px 14px',
              borderRadius: '8px',
              backgroundColor: '#DC2626',
              color: '#FFFFFF',
              border: 'none',
              fontSize: '0.78125rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <RefreshCw size={13} />
            <span>{t('dashboard.errorBanner.retry')}</span>
          </button>
        </div>
      )}

      {/* Pending Invitations Banner (If any) */}
      {!isLoading && !apiError && pendingInvites.length > 0 && (
        <div
          style={{
            backgroundColor: '#EFF6FF',
            border: '1px solid #BFDBFE',
            borderRadius: '12px',
            padding: '16px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Bell size={18} color="#2563EB" />
              <span style={{ fontSize: '0.875rem', fontWeight: 700, color: '#1E40AF' }}>
                {t('dashboard.invitations.bannerTitle', { count: pendingInvites.length })}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate && onNavigate('/portal/companies')}
              style={{
                fontSize: '0.75rem',
                color: '#2563EB',
                fontWeight: 700,
                background: 'none',
                border: 'none',
                cursor: 'pointer',
              }}
            >
              {t('dashboard.invitations.viewDetails')}
            </button>
          </div>

          <div className="portal-grid-cards" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))', gap: '12px' }}>
            {pendingInvites.map((inv) => (
              <div
                key={inv.id}
                style={{
                  backgroundColor: '#FFFFFF',
                  borderRadius: '9px',
                  padding: '12px 16px',
                  border: '1px solid #DBEAFE',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '12px',
                }}
              >
                <div>
                  <div style={{ fontSize: '0.875rem', fontWeight: 700, color: '#1E293B' }}>{inv.organizationName}</div>
                  <div style={{ fontSize: '0.75rem', color: '#64748B' }}>
                    {t('dashboard.invitations.fromPrefix')} {inv.inviterName} • {t('dashboard.invitations.roleLabel')}{' '}
                    <strong style={{ color: '#059669' }}>{inv.invitedRoleTitle}</strong>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    disabled={Boolean(processingInvite)}
                    onClick={() => handleAcceptInvite(inv.id)}
                    style={{
                      padding: '5px 10px',
                      borderRadius: '6px',
                      backgroundColor: '#059669',
                      color: '#FFFFFF',
                      fontSize: '0.75rem',
                      fontWeight: 700,
                      border: 'none',
                      cursor: processingInvite ? 'not-allowed' : 'pointer',
                      opacity: processingInvite ? 0.65 : 1,
                    }}
                  >
                    {processingInvite?.id === inv.id && processingInvite?.action === 'accept'
                      ? '...'
                      : t('dashboard.invitations.accept')}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(processingInvite)}
                    onClick={() => handleRejectInvite(inv.id)}
                    style={{
                      padding: '5px 10px',
                      borderRadius: '6px',
                      backgroundColor: '#F1F5F9',
                      color: '#64748B',
                      fontSize: '0.75rem',
                      fontWeight: 600,
                      border: '1px solid #CBD5E1',
                      cursor: processingInvite ? 'not-allowed' : 'pointer',
                      opacity: processingInvite ? 0.65 : 1,
                    }}
                  >
                    {processingInvite?.id === inv.id && processingInvite?.action === 'reject'
                      ? '...'
                      : t('dashboard.invitations.reject')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 4 KPIs Row (4 cards 1 hàng) */}
      <div
        className="portal-grid-4"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
          gap: '16px',
        }}
      >
        {/* KPI 1 */}
        <div
          style={{
            backgroundColor: '#FFFFFF',
            borderRadius: '12px',
            padding: '20px',
            border: '1px solid var(--dash-border, #E2E8F0)',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.04)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: '#64748B' }}>{t('dashboard.kpi.totalCompanies')}</span>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '8px',
                backgroundColor: '#EFF6FF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Building2 size={18} color="#2563EB" />
            </div>
          </div>
          <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#0F172A', lineHeight: 1 }}>
            {isLoading ? '...' : summary.totalCompanies}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#059669', marginTop: '8px', fontWeight: 600 }}>
            {isLoading ? t('dashboard.kpi.checking') : t('dashboard.kpi.activeCompaniesSub', { count: summary.activeCompanies })}
          </div>
        </div>

        {/* KPI 2 */}
        <div
          style={{
            backgroundColor: '#FFFFFF',
            borderRadius: '12px',
            padding: '20px',
            border: '1px solid var(--dash-border, #E2E8F0)',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.04)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: '#64748B' }}>{t('dashboard.kpi.activeCompanies')}</span>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '8px',
                backgroundColor: '#ECFDF5',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <CheckCircle2 size={18} color="#059669" />
            </div>
          </div>
          <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#059669', lineHeight: 1 }}>
            {isLoading ? '...' : summary.activeCompanies}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#64748B', marginTop: '8px' }}>
            {isLoading
              ? t('dashboard.kpi.syncing')
              : summary.totalCompanies > 0
              ? t('dashboard.kpi.activeRatio', { active: summary.activeCompanies, total: summary.totalCompanies })
              : t('dashboard.kpi.noActiveCompanies')}
          </div>
        </div>

        {/* KPI 3 */}
        <div
          onClick={() => onNavigate && onNavigate('/portal/notifications')}
          style={{
            backgroundColor: '#FFFFFF',
            borderRadius: '12px',
            padding: '20px',
            border: '1px solid var(--dash-border, #E2E8F0)',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.04)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            cursor: 'pointer',
            transition: 'all 0.15s ease',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: '#64748B' }}>{t('dashboard.kpi.unreadNotifs')}</span>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '8px',
                backgroundColor: summary.unreadNotifs > 0 ? '#FEF2F2' : '#F0FDF4',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Bell size={18} color={summary.unreadNotifs > 0 ? '#DC2626' : '#059669'} />
            </div>
          </div>
          <div style={{ fontSize: '1.75rem', fontWeight: 800, color: summary.unreadNotifs > 0 ? '#DC2626' : '#059669', lineHeight: 1 }}>
            {isLoading ? '...' : summary.unreadNotifs}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#64748B', marginTop: '8px' }}>
            {isLoading
              ? t('dashboard.kpi.checking')
              : summary.unreadNotifs > 0
              ? t('dashboard.kpi.unreadCountSub', { count: summary.unreadNotifs })
              : t('dashboard.kpi.allReadSub')}
          </div>
        </div>

        {/* KPI 4 */}
        <div
          onClick={() => onNavigate && onNavigate('/portal/security')}
          style={{
            backgroundColor: '#FFFFFF',
            borderRadius: '12px',
            padding: '20px',
            border: '1px solid var(--dash-border, #E2E8F0)',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.04)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            cursor: 'pointer',
            transition: 'all 0.15s ease',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: '#64748B' }}>{t('dashboard.kpi.accountSecurity')}</span>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '8px',
                backgroundColor: summary.twoFactorEnabled ? '#ECFDF5' : '#FFFBEB',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Shield size={18} color={summary.twoFactorEnabled ? '#059669' : '#D97706'} />
            </div>
          </div>
          <div style={{ fontSize: '1.75rem', fontWeight: 800, color: summary.twoFactorEnabled ? '#059669' : '#D97706', lineHeight: 1 }}>
            {isLoading ? '...' : summary.twoFactorEnabled ? t('dashboard.kpi.twoFaEnabled') : t('dashboard.kpi.twoFaDisabled')}
          </div>
          <div style={{ fontSize: '0.75rem', color: summary.twoFactorEnabled ? '#059669' : '#B45309', marginTop: '8px', fontWeight: 600 }}>
            {isLoading ? t('dashboard.kpi.checking') : summary.twoFactorEnabled ? t('dashboard.kpi.twoFaProtectedSub') : t('dashboard.kpi.twoFaRecommendSub')}
          </div>
        </div>
      </div>

      {/* Main Content Grid: Left (Company List) & Right (Recent Activity Feed) */}
      <div className="portal-grid-split" style={{ display: 'grid', gridTemplateColumns: '7fr 5fr', gap: '20px' }}>
        {/* Left Column: My Companies Quick Access */}
        <div
          style={{
            backgroundColor: '#FFFFFF',
            borderRadius: '12px',
            border: '1px solid var(--dash-border, #E2E8F0)',
            padding: '20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div>
              <h3 style={{ fontSize: '1rem', fontWeight: 800, color: '#0F172A', margin: 0 }}>
                {t('dashboard.companies.title')}
              </h3>
              <p style={{ fontSize: '0.78125rem', color: '#64748B', margin: '2px 0 0 0' }}>
                {t('dashboard.companies.subtitle')}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate && onNavigate('/portal/companies')}
              style={{
                fontSize: '0.78125rem',
                color: '#059669',
                fontWeight: 700,
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <span>{t('dashboard.companies.viewAll', { count: companies.length })}</span>
              <ArrowRight size={14} />
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {isLoading ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '10px',
                  padding: '48px 20px',
                  color: '#64748B',
                  fontSize: '0.875rem',
                }}
              >
                <Loader2 size={20} className="animate-spin" color="#059669" />
                <span>{t('dashboard.companies.loading')}</span>
              </div>
            ) : apiError ? (
              <div
                style={{
                  textAlign: 'center',
                  padding: '36px 20px',
                  backgroundColor: '#FFF5F5',
                  borderRadius: '10px',
                  border: '1px solid #FED7D7',
                  color: '#C53030',
                }}
              >
                <AlertCircle size={32} color="#E53E3E" style={{ margin: '0 auto 8px auto' }} />
                <div style={{ fontSize: '0.875rem', fontWeight: 700 }}>{t('dashboard.companies.errorTitle')}</div>
                <p style={{ fontSize: '0.75rem', color: '#742A2A', margin: '4px 0 0 0' }}>
                  {t('dashboard.companies.errorDesc')}
                </p>
              </div>
            ) : companies.length === 0 ? (
              /* Friendly Empty State khi Database chưa có Company */
              <div
                style={{
                  textAlign: 'center',
                  padding: '40px 20px',
                  backgroundColor: '#F8FAFC',
                  borderRadius: '10px',
                  border: '1px dashed #CBD5E1',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: '12px',
                }}
              >
                <div
                  style={{
                    width: '48px',
                    height: '48px',
                    borderRadius: '50%',
                    backgroundColor: '#EFF6FF',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#2563EB',
                  }}
                >
                  <Building2 size={24} />
                </div>
                <div>
                  <div style={{ fontSize: '0.9375rem', fontWeight: 700, color: '#1E293B' }}>
                    {t('dashboard.companies.emptyTitle')}
                  </div>
                  <p
                    style={{
                      fontSize: '0.8125rem',
                      color: '#64748B',
                      maxWidth: '400px',
                      margin: '6px auto 0 auto',
                      lineHeight: 1.5,
                    }}
                  >
                    {t('dashboard.companies.emptyDesc')}
                  </p>
                </div>
                {canCreateCompany && (
                  <button
                    type="button"
                    onClick={() => onNavigate && onNavigate('/portal/companies')}
                    style={{
                      marginTop: '6px',
                      padding: '8px 16px',
                      borderRadius: '8px',
                      backgroundColor: '#059669',
                      color: '#FFFFFF',
                      border: 'none',
                      fontSize: '0.78125rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      boxShadow: '0 2px 4px rgba(5, 150, 105, 0.2)',
                    }}
                  >
                    <Plus size={14} />
                    <span>{t('dashboard.companies.createNew')}</span>
                  </button>
                )}
              </div>
            ) : (
              companies.map((company) => (
                <div
                  key={company.id}
                  style={{
                    border: '1px solid #E2E8F0',
                    borderRadius: '10px',
                    padding: '14px 16px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    transition: 'all 0.15s ease',
                    backgroundColor: '#FFFFFF',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                    <div
                      style={{
                        width: '42px',
                        height: '42px',
                        borderRadius: '10px',
                        backgroundColor: '#EFF6FF',
                        color: '#2563EB',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '1.125rem',
                        fontWeight: 800,
                      }}
                    >
                      {company.name ? company.name.charAt(0).toUpperCase() : 'C'}
                    </div>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{ fontSize: '0.9375rem', fontWeight: 700, color: '#0F172A' }}>
                          {company.name}
                        </span>
                        <span
                          style={{
                            fontSize: '0.6875rem',
                            fontWeight: 700,
                            padding: '1px 8px',
                            borderRadius: '9999px',
                            backgroundColor:
                              company.role === 'SME_OWNER' || String(company.roleTitle || '').toUpperCase().includes('OWNER')
                                ? '#ECFDF5'
                                : company.role === 'DEVOPS'
                                ? '#EFF6FF'
                                : '#F1F5F9',
                            color:
                              company.role === 'SME_OWNER' || String(company.roleTitle || '').toUpperCase().includes('OWNER')
                                ? '#065F46'
                                : company.role === 'DEVOPS'
                                ? '#1E40AF'
                                : '#475569',
                          }}
                        >
                          {(() => {
                            const r = String(company.role || company.roleTitle || '').toUpperCase();
                            if (r.includes('OWNER') || r.includes('CHỦ')) return 'SME OWNER';
                            if (r.includes('DEVOPS') || r.includes('KỸ SƯ')) return 'DEVOPS';
                            if (r.includes('VIEWER') || r.includes('GIÁM SÁT') || r.includes('QUAN SÁT')) return 'VIEWER';
                            return company.role || 'SME OWNER';
                          })()}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.75rem', color: '#64748B', marginTop: '3px' }}>
                        {t('dashboard.companies.infraSummary', {
                          clusters: company.clustersCount || 0,
                          workloads: company.activeWorkloads || 0,
                        })}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleEnterCompany(company)}
                    style={{
                      padding: '8px 14px',
                      borderRadius: '8px',
                      backgroundColor: '#059669',
                      color: '#FFFFFF',
                      border: 'none',
                      fontSize: '0.78125rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      boxShadow: '0 2px 4px rgba(5, 150, 105, 0.2)',
                    }}
                  >
                    <span>{t('dashboard.companies.enterWorkspace')}</span>
                    <ArrowRight size={13} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Right Column: Notifications & Recent Personal Activity */}
        <div
          style={{
            backgroundColor: '#FFFFFF',
            borderRadius: '12px',
            border: '1px solid var(--dash-border, #E2E8F0)',
            padding: '20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', backgroundColor: '#F1F5F9', padding: '3px', borderRadius: '8px' }}>
              <button
                type="button"
                onClick={() => setActiveRightTab('notifications')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '5px 10px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: activeRightTab === 'notifications' ? '#FFFFFF' : 'transparent',
                  color: activeRightTab === 'notifications' ? '#0F172A' : '#64748B',
                  fontWeight: 700,
                  fontSize: '0.8125rem',
                  cursor: 'pointer',
                  boxShadow: activeRightTab === 'notifications' ? '0 1px 3px rgba(0,0,0,0.06)' : 'none',
                  transition: 'all 0.15s ease',
                }}
              >
                <Bell size={13} color={activeRightTab === 'notifications' ? '#2563EB' : '#64748B'} />
                <span>{t('dashboard.rightPanel.tabNotifications')}</span>
                {summary.unreadNotifs > 0 && (
                  <span
                    style={{
                      fontSize: '0.625rem',
                      fontWeight: 800,
                      backgroundColor: '#DC2626',
                      color: '#FFFFFF',
                      padding: '1px 6px',
                      borderRadius: '10px',
                    }}
                  >
                    {summary.unreadNotifs}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setActiveRightTab('activity')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '5px 10px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: activeRightTab === 'activity' ? '#FFFFFF' : 'transparent',
                  color: activeRightTab === 'activity' ? '#0F172A' : '#64748B',
                  fontWeight: 700,
                  fontSize: '0.8125rem',
                  cursor: 'pointer',
                  boxShadow: activeRightTab === 'activity' ? '0 1px 3px rgba(0,0,0,0.06)' : 'none',
                  transition: 'all 0.15s ease',
                }}
              >
                <Activity size={13} color={activeRightTab === 'activity' ? '#059669' : '#64748B'} />
                <span>{t('dashboard.rightPanel.tabActivity')}</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => onNavigate && onNavigate(activeRightTab === 'notifications' ? '/portal/notifications' : '/portal/activity')}
              style={{
                fontSize: '0.78125rem',
                color: activeRightTab === 'notifications' ? '#2563EB' : '#059669',
                fontWeight: 700,
                background: 'none',
                border: 'none',
                cursor: 'pointer',
              }}
            >
              {activeRightTab === 'notifications'
                ? t('dashboard.rightPanel.viewAllNotifications')
                : t('dashboard.rightPanel.viewActivityLog')}
            </button>
          </div>

          {activeRightTab === 'notifications' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {summary.recentNotifications && summary.recentNotifications.length > 0 ? (
                summary.recentNotifications.map((notif) => (
                  <div
                    key={notif.id}
                    onClick={() => onNavigate && onNavigate('/portal/notifications')}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '12px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      backgroundColor: notif.read ? '#FFFFFF' : '#F0FDF4',
                      border: notif.read ? '1px solid #F1F5F9' : '1px solid #BBF7D0',
                      cursor: 'pointer',
                      transition: 'background-color 0.15s ease',
                    }}
                  >
                    <div
                      style={{
                        width: '32px',
                        height: '32px',
                        borderRadius: '8px',
                        backgroundColor:
                          notif.type === 'INVITATION'
                            ? '#EFF6FF'
                            : notif.type === 'SECURITY'
                            ? '#FEF2F2'
                            : notif.type === 'SUCCESS' || notif.severity === 'SUCCESS'
                            ? '#ECFDF5'
                            : '#F8FAFC',
                        color:
                          notif.type === 'INVITATION'
                            ? '#2563EB'
                            : notif.type === 'SECURITY'
                            ? '#DC2626'
                            : notif.type === 'SUCCESS' || notif.severity === 'SUCCESS'
                            ? '#059669'
                            : '#475569',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        marginTop: '2px',
                      }}
                    >
                      {notif.type === 'INVITATION' ? (
                        <Building2 size={16} />
                      ) : notif.type === 'SECURITY' ? (
                        <Shield size={16} />
                      ) : (
                        <Bell size={16} />
                      )}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                        <div style={{ fontSize: '0.8125rem', fontWeight: 700, color: '#1E293B' }}>{notif.title}</div>
                        {!notif.read && (
                          <span style={{ width: '7px', height: '7px', borderRadius: '50%', backgroundColor: '#059669', flexShrink: 0 }} />
                        )}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: '#64748B', marginTop: '2px', lineHeight: 1.4 }}>{notif.message || notif.description}</div>
                      <div style={{ fontSize: '0.6875rem', color: '#94A3B8', marginTop: '3px' }}>{notif.timestamp}</div>
                    </div>
                  </div>
                ))
              ) : (
                <div
                  style={{
                    textAlign: 'center',
                    padding: '30px 16px',
                    color: '#94A3B8',
                    fontSize: '0.8125rem',
                    border: '1px dashed #E2E8F0',
                    borderRadius: '8px',
                  }}
                >
                  {t('dashboard.rightPanel.emptyNotifications')}
                </div>
              )}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {summary.recentActivities && summary.recentActivities.length > 0 ? (
                summary.recentActivities.map((act) => (
                  <div key={act.id} style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
                    <div
                      style={{
                        width: '30px',
                        height: '30px',
                        borderRadius: '8px',
                        backgroundColor:
                          act.category === 'AUTH'
                            ? '#EFF6FF'
                            : act.category === 'SECURITY'
                            ? '#FEF3C7'
                            : act.category === 'COMPANY'
                            ? '#ECFDF5'
                            : '#F1F5F9',
                        color:
                          act.category === 'AUTH'
                            ? '#2563EB'
                            : act.category === 'SECURITY'
                            ? '#D97706'
                            : act.category === 'COMPANY'
                            ? '#059669'
                            : '#475569',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        marginTop: '2px',
                      }}
                    >
                      <Activity size={15} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: '0.8125rem', fontWeight: 700, color: '#1E293B' }}>{act.title}</div>
                      <div style={{ fontSize: '0.75rem', color: '#64748B', marginTop: '1px' }}>{act.description}</div>
                      <div style={{ fontSize: '0.6875rem', color: '#94A3B8', marginTop: '2px' }}>{act.timestamp}</div>
                    </div>
                  </div>
                ))
              ) : (
                <div
                  style={{
                    textAlign: 'center',
                    padding: '30px 16px',
                    color: '#94A3B8',
                    fontSize: '0.8125rem',
                    border: '1px dashed #E2E8F0',
                    borderRadius: '8px',
                  }}
                >
                  {t('dashboard.rightPanel.emptyActivities')}
                </div>
              )}
            </div>
          )}        </div>
      </div>
    </div>
  );
};

export default PersonalDashboardPage;
