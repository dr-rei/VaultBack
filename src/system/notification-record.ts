import crypto from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { NotificationEvent } from './system.service';

export type NotificationKind =
  | 'first_failure' | 'recovered' | 'final_failure' | 'success' | 'missed_start' | 'stale' | 'long_running'
  | 'schedule_error' | 'schedule_recovered'
  | 'restore_success' | 'restore_failed' | 'rehearsal_failed' | 'pitr_gap'
  | 'storage_failed' | 'capacity_warning' | 'backup_success';

export interface NotificationRecord {
  eventId: string; executionId?: string; incidentId?: string;
  kind: NotificationKind;
  pairs?: { connectionId: string; storageTargetId: string; required?: boolean; status?: string }[];
  message: string; preference?: NotificationEvent;
  /** Set by `SystemService.notifyOnce`: rows sharing it form one cooldown group. */
  cooldownKey?: string;
}

const KIND_PREFERENCE: Partial<Record<NotificationKind, NotificationEvent>> = {
  first_failure: 'backup_failed', final_failure: 'backup_failed', schedule_error: 'backup_failed',
  recovered: 'backup_recovered', schedule_recovered: 'backup_recovered',
  success: 'backup_success', backup_success: 'backup_success',
  stale: 'backup_stale', missed_start: 'backup_missed_start', long_running: 'backup_long_running',
  restore_success: 'restore_success', restore_failed: 'restore_failed', rehearsal_failed: 'rehearsal_failed', pitr_gap: 'pitr_gap',
  storage_failed: 'storage_failed', capacity_warning: 'capacity_warning'
};

/**
 * Writes one alert into the Notification outbox. This is the only way an alert is sent: the outbox
 * worker delivers it with bounded retries and keeps the evidence. The event ID deduplicates intent,
 * so recording the same event twice sends it once. The preference is checked at delivery time.
 */
export function recordNotification(store: DatabaseService, event: NotificationRecord) {
  const preference = event.preference || KIND_PREFERENCE[event.kind] || 'backup_long_running';
  const now = store.now();
  store.db.prepare('INSERT OR IGNORE INTO notification_outbox(id,event_id,execution_id,incident_id,kind,payload_json,next_attempt_at,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(event.eventId, event.eventId, event.executionId || null, event.incidentId || null, event.kind, JSON.stringify({ ...event, pairs: event.pairs || [], preference }), now, now);
}

/** A unique event ID for alerts that have no natural identity (each call is a new alert). */
export function uniqueNotificationId(prefix: string) { return `${prefix}:${crypto.randomUUID()}`; }
