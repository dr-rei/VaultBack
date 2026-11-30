// Benchmark for the protection snapshot pushed over SSE. Runs against a disposable DATA_DIR only.
//   npx tsx scripts/bench-realtime-snapshots.ts [schedules=20] [runsPerPair=250] [connections=10]
// Reports one ProtectionService.assess() call with and without the per-pair indexes, and one realtime
// tick for N streams with the provider computed per connection (old) and shared (current).
import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';

async function main() {
  const [schedules, runsPerPair, connections] = process.argv.slice(2).map(Number);
  const jobCount = schedules || 20; const perPair = runsPerPair || 250; const streams = connections || 10;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-bench-'));
  process.env.DATA_DIR = dataDir;
  const { DatabaseService } = await import('../src/database/database.service');
  const { ProtectionService } = await import('../src/backup/protection.service');
  const { RealtimeService } = await import('../src/system/realtime.service');
  const database = new DatabaseService(); await database.onModuleInit();
  const db = database.db; const now = new Date();
  db.transaction(() => {
    for (const id of ['c1', 'c2']) db.prepare('INSERT INTO database_connections(id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, id, 'mysql', 'localhost', 3306, 'u', 'x', 'db', now.toISOString());
    for (const id of ['s1', 's2']) db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run(id, id, 'local', 'x', now.toISOString());
    let sequence = 0;
    for (let job = 0; job < jobCount; job++) {
      const jobId = `j${job}`;
      db.prepare('INSERT INTO backup_jobs(id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,database_scope,database_names,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(jobId, jobId, 'c1', 's1', '0 * * * *', 'b', 'selected', '["db"]', '2026-01-01T00:00:00Z');
      for (const [position, connection] of ['c1', 'c2'].entries()) db.prepare('INSERT INTO backup_job_connections(job_id,connection_id,database_names,position) VALUES (?,?,?,?)').run(jobId, connection, '["db"]', position);
      for (const [position, target] of ['s1', 's2'].entries()) db.prepare('INSERT INTO backup_job_storages(job_id,storage_target_id,position) VALUES (?,?,?)').run(jobId, target, position);
      for (const connection of ['c1', 'c2']) for (const target of ['s1', 's2']) for (let run = 0; run < perPair; run++) {
        const stamp = new Date(now.getTime() - run * 3600000).toISOString();
        db.prepare('INSERT INTO backup_runs(id,job_id,status,started_at,finished_at,database_connection_id,storage_target_id,database_scope,database_names,backup_layout,backup_objects,insert_mode,compression,backup_encryption,verification_status,artifact_sequence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(`r${++sequence}`, jobId, 'success', stamp, stamp, connection, target, 'selected', '["db"]', 'single', '{"views":true,"routines":true,"triggers":true,"events":true}', 'extended', 'gzip', 'none', 'passed', sequence);
      }
    }
  });
  const protection = new ProtectionService(database);
  const time = (work: () => void, repeat = 5) => {
    work();
    const samples: number[] = [];
    for (let index = 0; index < repeat; index++) { const start = performance.now(); work(); samples.push(performance.now() - start); }
    samples.sort((a, b) => a - b); return samples[Math.floor(samples.length / 2)];
  };
  const tick = (scope: 'connection' | 'shared') => {
    const realtime = new RealtimeService();
    let calls = 0;
    realtime.registerSnapshotProvider('protection', () => { calls++; return { at: performance.now(), items: protection.assess(now) }; }, scope);
    for (let index = 0; index < streams; index++) {
      const response = Object.assign(new EventEmitter(), { write: () => true, writeHead: () => undefined, flushHeaders: () => undefined, end: () => undefined, writableEnded: false, destroyed: false });
      realtime.connect(response as any, `u${index}`, 'viewer', 'ip', `t${index}`, ['protection']);
    }
    calls = 0;
    const median = time(() => (realtime as any).pushSnapshots(), 3);
    const assessCallsPerTick = calls / 4;
    realtime.onApplicationShutdown();
    return { ms: +median.toFixed(1), assessCallsPerTick };
  };
  const indexes = ['idx_runs_job_conn_target_finished', 'idx_execution_pairs_identity'];
  const present = indexes.filter(name => db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name));
  const indexed = { assessMs: +time(() => protection.assess(now)).toFixed(1), tickPerConnection: tick('connection'), tickShared: tick('shared') };
  for (const name of present) db.exec(`DROP INDEX ${name}`);
  const unindexed = { assessMs: +time(() => protection.assess(now)).toFixed(1), tickPerConnection: tick('connection'), tickShared: tick('shared') };
  const pairs = jobCount * 4;
  console.log(JSON.stringify({ dataset: { schedules: jobCount, pairs, runs: pairs * perPair, streams, indexesPresent: present }, withIndexes: present.length ? indexed : null, withoutIndexes: unindexed }, null, 2));
  database.onModuleDestroy();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

main().catch(error => { console.error(error); process.exit(1); });
