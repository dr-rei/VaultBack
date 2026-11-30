import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { ProtectionService } from '../backup/protection.service';
import { SystemService } from './system.service';

export type MetricSample = { labels?: Record<string, string>; value: number };
export type MetricFamily = { name: string; help: string; type: 'gauge' | 'counter'; samples: MetricSample[] };

/** Per-pair series are capped so a large installation cannot create unbounded label cardinality. */
export const METRICS_MAX_PAIR_SERIES = 500;

const escapeHelp = (value: string) => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
const escapeLabel = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const formatValue = (value: number) => Number.isNaN(value) ? 'NaN' : value === Infinity ? '+Inf' : value === -Infinity ? '-Inf' : String(value);

/** Prometheus text exposition format 0.0.4, written by hand (no client library). */
export function renderPrometheus(families: MetricFamily[]): string {
  const lines: string[] = [];
  for (const family of families) {
    lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`, `# TYPE ${family.name} ${family.type}`);
    for (const sample of family.samples) {
      const labels = Object.entries(sample.labels || {});
      const labelText = labels.length ? `{${labels.map(([key, value]) => `${key}="${escapeLabel(String(value))}"`).join(',')}}` : '';
      lines.push(`${family.name}${labelText} ${formatValue(sample.value)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Fills known label values with zero so series do not disappear when a count drops to none. */
function counts(rows: { key: string; count: number }[], known: string[], label: string, extra: Record<string, string> = {}): MetricSample[] {
  const values = new Map(known.map(key => [key, 0]));
  for (const row of rows) if (/^[a-z_]{1,40}$/.test(String(row.key))) values.set(String(row.key), (values.get(String(row.key)) || 0) + Number(row.count || 0));
  return [...values].map(([key, value]) => ({ labels: { ...extra, [label]: key }, value }));
}

@Injectable()
export class MetricsService {
  /** Cap for per-pair and per-schedule series; a field, not a constructor parameter, so Nest does not try to inject it. */
  maxPairSeries = METRICS_MAX_PAIR_SERIES;
  constructor(private readonly database: DatabaseService, private readonly protection: ProtectionService, private readonly system: SystemService) {}

  render(now = new Date()): string {
    const db = this.database.db;
    const all = (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as any[];
    const assessments = this.protection.assess(now);
    const pairStatus = all('SELECT status AS key, COUNT(*) AS count FROM backup_execution_pairs WHERE status IN (\'queued\',\'retry_wait\',\'running\',\'cancel_requested\') GROUP BY status');
    const queueDepth = pairStatus.filter(row => row.key === 'queued' || row.key === 'retry_wait').reduce((sum, row) => sum + Number(row.count), 0);
    const tally = (values: string[]) => Object.entries(values.reduce<Record<string, number>>((acc, value) => { acc[value] = (acc[value] || 0) + 1; return acc; }, {})).map(([key, count]) => ({ key, count }));
    const ordered = [...assessments].sort((a, b) => `${a.jobId}\u0000${a.connectionId}\u0000${a.storageTargetId}`.localeCompare(`${b.jobId}\u0000${b.connectionId}\u0000${b.storageTargetId}`));
    const verified = ordered.filter(item => item.latestVerifiedAt && Number.isFinite(Date.parse(item.latestVerifiedAt)));
    const pairSeries = verified.slice(0, this.maxPairSeries);
    const schedules = all('SELECT id, name FROM backup_jobs WHERE archived_at IS NULL ORDER BY id').slice(0, this.maxPairSeries);
    const restoreResults: Record<string, number> = { succeeded: 0, failed: 0, rejected: 0 };
    for (const row of all("SELECT metadata_json FROM audit_logs WHERE action='backup.restore'")) {
      let result: unknown; try { result = JSON.parse(row.metadata_json || '{}')?.result; } catch {}
      // Rows without a result are interceptor records of refused requests (for example 403), not restore attempts.
      if (typeof result === 'string' && result in restoreResults) restoreResults[result]++;
    }
    const rehearsals = (table: string) => all(`SELECT status AS key, COUNT(*) AS count FROM ${table} WHERE finished_at IS NOT NULL GROUP BY status`);
    const families: MetricFamily[] = [
      { name: 'vaultback_build_info', help: 'VaultBack build information.', type: 'gauge', samples: [{ labels: { version: this.system.getAppVersion(), node_version: process.version }, value: 1 }] },
      { name: 'vaultback_execution_queue_depth', help: 'Execution pairs waiting to start (queued or waiting to retry).', type: 'gauge', samples: [{ value: queueDepth }] },
      { name: 'vaultback_execution_pairs', help: 'Active execution pairs by status.', type: 'gauge', samples: counts(pairStatus, ['queued', 'retry_wait', 'running', 'cancel_requested'], 'status') },
      { name: 'vaultback_protection_pairs', help: 'Schedule pairs (connection and storage target) by freshness status.', type: 'gauge', samples: counts(tally(assessments.map(item => item.freshnessStatus)), ['fresh', 'grace', 'stale', 'unknown', 'paused'], 'freshness') },
      { name: 'vaultback_protection_stale_pairs', help: 'Schedule pairs whose last verified artifact is older than the maximum verified age, or that have none after their grace.', type: 'gauge', samples: [{ value: assessments.filter(item => item.freshnessStatus === 'stale').length }] },
      { name: 'vaultback_protection_missed_start_pairs', help: 'Schedule pairs with a missed scheduled start.', type: 'gauge', samples: [{ value: assessments.filter(item => item.missedStartStatus === 'missed').length }] },
      { name: 'vaultback_protection_long_running_pairs', help: 'Schedule pairs whose current attempt runs longer than the warning threshold.', type: 'gauge', samples: [{ value: assessments.filter(item => item.longRunningStatus === 'long_running').length }] },
      { name: 'vaultback_open_incidents', help: 'Open protection incidents by kind.', type: 'gauge', samples: counts(all("SELECT kind AS key, COUNT(*) AS count FROM protection_incidents WHERE status='open' GROUP BY kind"), ['freshness', 'missed_start', 'long_running'], 'kind') },
      { name: 'vaultback_notification_outbox', help: 'Notification outbox rows awaiting delivery or given up on, by status.', type: 'gauge', samples: counts(all("SELECT status AS key, COUNT(*) AS count FROM notification_outbox WHERE status IN ('pending','retrying','exhausted') GROUP BY status"), ['pending', 'retrying', 'exhausted'], 'status') },
      { name: 'vaultback_pair_last_verified_age_seconds', help: 'Seconds since the latest verified artifact that matches the current configuration, per schedule pair. Pairs without one have no series.', type: 'gauge', samples: pairSeries.map(item => ({ labels: { schedule_id: item.jobId, connection_id: item.connectionId, storage_target_id: item.storageTargetId }, value: Math.max(0, Math.round((now.getTime() - Date.parse(item.latestVerifiedAt!)) / 1000)) })) },
      { name: 'vaultback_schedule_info', help: 'Schedule names by schedule ID, for joining with per-pair series.', type: 'gauge', samples: schedules.map(row => ({ labels: { schedule_id: String(row.id), name: String(row.name) }, value: 1 })) },
      { name: 'vaultback_metrics_pair_series_truncated', help: `1 when per-pair or per-schedule series were capped at ${this.maxPairSeries}.`, type: 'gauge', samples: [{ value: verified.length > this.maxPairSeries || all('SELECT COUNT(*) AS count FROM backup_jobs WHERE archived_at IS NULL')[0].count > this.maxPairSeries ? 1 : 0 }] },
      { name: 'vaultback_restores_total', help: 'Operator restores recorded in the audit log, by result.', type: 'counter', samples: Object.entries(restoreResults).map(([result, value]) => ({ labels: { result }, value })) },
      { name: 'vaultback_rehearsals_total', help: 'Finished restore rehearsals by kind (artifact, pitr, scheduled recovery test) and result.', type: 'counter', samples: [
        ...counts(rehearsals('artifact_rehearsals'), ['passed', 'warning', 'failed'], 'result', { kind: 'artifact' }),
        ...counts(rehearsals('pitr_rehearsals'), ['passed', 'warning', 'failed'], 'result', { kind: 'pitr' }),
        ...counts(rehearsals('recovery_tests'), ['passed', 'warning', 'failed'], 'result', { kind: 'scheduled' })
      ] }
    ];
    return renderPrometheus(families);
  }
}
