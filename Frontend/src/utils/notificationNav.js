/**
 * Resolve the navigation target for an in-app notification consistently across
 * TopHeader bell popover, Dashboard Notification Center, and Personal Portal.
 */
export function resolveNotificationDestination(notification, fallbackRoute = null) {
  if (!notification) return fallbackRoute;

  const direct = notification.actionPath || notification.link;
  if (direct) return direct;

  const incidentId = notification.incidentId || notification.incident_id;
  if (incidentId) {
    return `/dashboard/incidents?incident=${incidentId}`;
  }

  const relatedType = String(
    notification.relatedResourceType || notification.related_resource_type || ''
  ).toUpperCase();
  const relatedId = notification.relatedResourceId || notification.related_resource_id;
  if (relatedType === 'INCIDENT' && relatedId) {
    return `/dashboard/incidents?incident=${relatedId}`;
  }

  if (notification.type === 'INVITATION') {
    return '/portal/companies';
  }

  return fallbackRoute;
}

export function isNotificationUnread(notification) {
  if (!notification) return false;
  if (notification.read !== undefined) return !Boolean(notification.read);
  return Boolean(notification.unread);
}

export function formatNotificationTitle(title) {
  if (!title) return '';
  return String(title).replace(/\[INC-[A-Za-z0-9_-]+\]\s*/gi, '').trim();
}
