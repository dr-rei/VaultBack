import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';

export type RealtimeTopic = 'processes' | 'backup_runs' | 'sessions' | 'rate_limit' | 'updates' | 'storage_health' | 'downloads' | 'recovery_tests' | 'pitr_rehearsals' | 'executions' | 'protection' | 'notification_deliveries';
type Role = 'admin' | 'operator' | 'viewer' | string;
type Connection = {
  id: string;
  userId: string;
  role: Role;
  ip: string;
  sessionToken: string;
  query: Record<string, string>;
  response: ServerResponse;
  topics: Set<RealtimeTopic>;
  heartbeat: ReturnType<typeof setInterval>;
  connectedAt: number;
  snapshotFingerprints: Map<RealtimeTopic, string>;
};
export type RealtimeSnapshotContext = { userId: string; role: Role; ip: string; sessionToken: string; query: Record<string, string> };
type SnapshotProvider = (context: RealtimeSnapshotContext) => unknown;
/**
 * How far one snapshot computation is shared within a tick: 'shared' once for every connection,
 * 'role' once per role, 'connection' (default) once per connection, for session- or query-specific payloads.
 * Topic filters still adapt every payload to each connection's current role.
 */
export type SnapshotScope = 'shared' | 'role' | 'connection';
type SnapshotResult = { payload: unknown; fingerprint: string } | null;
type TopicFilter = (payload: any, role: Role) => unknown;

// Live process output is raw client text (hostnames, paths, error messages); only administrators see it.
export function redactProcessLogs<T>(payload: T, role: Role): T {
  if (role === 'admin' || !payload || typeof payload !== 'object' || !Array.isArray((payload as any).items)) return payload;
  return { ...(payload as any), items: (payload as any).items.map((item: any) => ({ ...item, logs: [], logsHidden: true })) };
}

@Injectable()
export class RealtimeService implements OnApplicationShutdown {
  private readonly logger = new Logger(RealtimeService.name);
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<RealtimeTopic, { payload: unknown; timer: ReturnType<typeof setTimeout> }>();
  private readonly snapshots = new Map<RealtimeTopic, { provider: SnapshotProvider; scope: SnapshotScope }>();
  private readonly snapshotTimer: ReturnType<typeof setInterval>;
  private sessionValidator?: (token: string) => {user_id: string; role: string} | undefined;
  setSessionValidator(validator: (token: string) => {user_id: string; role: string} | undefined) { this.sessionValidator = validator; }
  private readonly filters = new Map<RealtimeTopic, TopicFilter>();
  private sequence = 0;
  // Limits are per session and per user, never per IP address: users behind one proxy or NAT
  // must not be able to close each other's streams. Eviction only closes the same user's oldest streams.
  private readonly maxConnectionsPerSession = 3;
  private readonly maxConnectionsPerUser = 5;

  constructor() {
    this.registerTopicFilter('processes', redactProcessLogs);
    this.snapshotTimer = setInterval(() => this.pushSnapshots(), 2000);
    this.snapshotTimer.unref?.();
  }

  allowedTopics(role: Role): RealtimeTopic[] {
    const common: RealtimeTopic[] = ['processes', 'backup_runs', 'storage_health', 'downloads', 'executions', 'protection'];
    return role === 'admin' ? [...common, 'sessions', 'rate_limit', 'updates', 'recovery_tests', 'pitr_rehearsals', 'notification_deliveries'] : common;
  }

  connect(response: ServerResponse, userId: string, role: Role, ip: string, sessionToken: string, requestedTopics: string[] = [], query: Record<string, string> = {}) {
    const allowed = new Set(this.allowedTopics(role));
    const topics = new Set<RealtimeTopic>(requestedTopics.filter((topic): topic is RealtimeTopic => allowed.has(topic as RealtimeTopic)));
    if (!topics.size) for (const topic of allowed) topics.add(topic);

    const bySession = [...this.connections.values()].filter(connection => connection.sessionToken === sessionToken && connection.userId === userId).sort((a, b) => a.connectedAt - b.connectedAt);
    for (const connection of bySession.slice(0, Math.max(0, bySession.length - this.maxConnectionsPerSession + 1))) this.close(connection.id);
    const byUser = [...this.connections.values()].filter(connection => connection.userId === userId).sort((a, b) => a.connectedAt - b.connectedAt);
    for (const connection of byUser.slice(0, Math.max(0, byUser.length - this.maxConnectionsPerUser + 1))) this.close(connection.id);

    const id = `${Date.now().toString(36)}-${(++this.sequence).toString(36)}`;
    const connection: Connection = {
      id,
      userId,
      role,
      ip,
      sessionToken,
      query,
      response,
      topics,
      heartbeat: setInterval(() => {
        if (!this.writeRaw(connection, ': heartbeat\n\n')) this.close(id);
      }, 25000),
      connectedAt: Date.now(),
      snapshotFingerprints: new Map()
    };
    connection.heartbeat.unref?.();
    this.connections.set(id, connection);
    response.once('close', () => this.close(id));
    response.once('error', () => this.close(id));
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff'
    });
    response.flushHeaders?.();
    this.writeEvent(connection, 'connected', { topics: [...topics], reconnect: true });
    this.pushConnectionSnapshots(connection);
    return id;
  }

  publish(topic: RealtimeTopic, payload: unknown) {
    const serialized = JSON.stringify(payload);
    const fingerprint = serialized === undefined ? null : createHash('sha256').update(serialized).digest('hex');
    for (const connection of this.connections.values()) {
      if (!connection.topics.has(topic)) continue;
      if (!this.writeEvent(connection, topic, payload)) this.close(connection.id);
      else if (topic !== 'processes' && fingerprint && connection.topics.has(topic)) connection.snapshotFingerprints.set(topic, fingerprint);
    }
  }

  publishToUser(topic: RealtimeTopic, userId: string, payload: unknown) {
    for (const connection of this.connections.values()) {
      if (connection.userId !== userId || !connection.topics.has(topic)) continue;
      if (!this.writeEvent(connection, topic, payload)) this.close(connection.id);
    }
  }

  publishThrottled(topic: RealtimeTopic, payload: unknown, delayMs = 500) {
    const current = this.pending.get(topic);
    if (current) {
      current.payload = payload;
      return;
    }
    const timer = setTimeout(() => {
      const pending = this.pending.get(topic);
      this.pending.delete(topic);
      if (pending) this.publish(topic, pending.payload);
    }, delayMs);
    timer.unref?.();
    this.pending.set(topic, { payload, timer });
  }

  disconnectUser(userId: string) {
    for (const connection of this.connections.values()) if (connection.userId === userId) this.close(connection.id);
  }

  disconnectAll() {
    for (const connection of this.connections.values()) this.close(connection.id);
  }

  connectionCount() { return this.connections.size; }

  onApplicationShutdown() {
    clearInterval(this.snapshotTimer);
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    this.disconnectAll();
  }

  registerSnapshotProvider(topic: RealtimeTopic, provider: SnapshotProvider, scope: SnapshotScope = 'connection') { this.snapshots.set(topic, { provider, scope }); }
  // A filter adapts a topic's payload to the role of each connection, for published events and snapshots alike.
  registerTopicFilter(topic: RealtimeTopic, filter: TopicFilter) { this.filters.set(topic, filter); }

  private pushSnapshots() {
    // One tick cache: shared and role-scoped snapshots are computed and fingerprinted once per tick.
    const tick = new Map<string, SnapshotResult>();
    for (const connection of this.connections.values()) {
      this.pushConnectionSnapshots(connection, tick);
    }
  }

  private snapshot(topic: RealtimeTopic, connection: Connection, tick: Map<string, SnapshotResult>): SnapshotResult {
    const registered = this.snapshots.get(topic);
    if (!registered) return null;
    const cacheKey = registered.scope === 'shared' ? topic : registered.scope === 'role' ? `${topic}:${connection.role}` : null;
    if (cacheKey && tick.has(cacheKey)) return tick.get(cacheKey)!;
    let result: SnapshotResult = null;
    try {
      const payload = registered.provider({ userId: connection.userId, role: connection.role, ip: connection.ip, sessionToken: connection.sessionToken, query: connection.query });
      const serialized = payload === null || payload === undefined ? undefined : JSON.stringify(payload);
      if (serialized !== undefined) result = { payload, fingerprint: createHash('sha256').update(serialized).digest('hex') };
    } catch (error: any) {
      this.logger.debug(`Realtime snapshot failed for ${topic}: ${String(error?.message || error).slice(0, 160)}`);
    }
    if (cacheKey) tick.set(cacheKey, result);
    return result;
  }

  private pushConnectionSnapshots(connection: Connection, tick = new Map<string, SnapshotResult>()) {
    if (!this.validate(connection)) return;
    for (const topic of connection.topics) {
      const result = this.snapshot(topic, connection, tick);
      if (!result) continue;
      const { payload, fingerprint } = result;
      try {
        // Process snapshots are also liveness evidence, including while idle.
        // Other snapshots need delivery only when their per-connection content changes.
        if (topic !== 'processes' && connection.snapshotFingerprints.get(topic) === fingerprint) continue;
        if (!this.writeEvent(connection, topic, payload)) { this.close(connection.id); return; }
        if (connection.topics.has(topic)) connection.snapshotFingerprints.set(topic, fingerprint);
      } catch (error: any) {
        this.logger.debug(`Realtime snapshot failed for ${topic}: ${String(error?.message || error).slice(0, 160)}`);
      }
    }
  }

  private writeEvent(connection: Connection, event: string, payload: unknown) {
    if (!this.validate(connection)) return false;
    if (event !== 'connected' && !connection.topics.has(event as RealtimeTopic)) return true;
    const filter = this.filters.get(event as RealtimeTopic);
    const visible = filter ? filter(payload, connection.role) : payload;
    return this.writeRaw(connection, `event: ${event}\ndata: ${JSON.stringify(visible)}\n\n`);
  }

  private validate(connection: Connection) {
    if (!this.sessionValidator) return true;
    const session = this.sessionValidator(connection.sessionToken);
    if (!session || session.user_id !== connection.userId) { this.close(connection.id); return false; }
    connection.role = session.role;
    const allowed = new Set(this.allowedTopics(session.role));
    for (const topic of connection.topics) if (!allowed.has(topic)) {
      connection.topics.delete(topic);
      connection.snapshotFingerprints.delete(topic);
    }
    return true;
  }
  private writeRaw(connection: Connection, value: string) {
    if (!this.validate(connection)) return false;
    try {
      if (connection.response.writableEnded || connection.response.destroyed) return false;
      connection.response.write(value);
      return true;
    } catch (error: any) {
      this.logger.debug(`Realtime connection ${connection.id} closed: ${String(error?.message || error).slice(0, 120)}`);
      return false;
    }
  }

  private close(id: string) {
    const connection = this.connections.get(id);
    if (!connection) return;
    this.connections.delete(id);
    clearInterval(connection.heartbeat);
    try { if (!connection.response.writableEnded) connection.response.end(); } catch {}
  }
}
