import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Work claims serialize long work (PITR capture) per key across service instances and processes
 * that share one DATA_DIR. A claim is a file created atomically with a hard link, so it is never
 * seen half-written. Its owner is identified by PID plus a per-process-run instance ID and the host
 * boot time, and it refreshes the file's modification time as a heartbeat while held. A claim is
 * stale when its process run is gone: same PID but another run (PID reuse), written before the host
 * rebooted, dead PID, or a live PID whose heartbeat stopped (an unrelated process reused the PID).
 */
export const PROCESS_INSTANCE_ID = crypto.randomUUID();
export const WORK_CLAIM_HEARTBEAT_MS = 30_000;
export const WORK_CLAIM_STALE_MS = 120_000;
const BOOT_TIME_TOLERANCE_MS = 120_000;

type HeldClaim = { token: string; raw: string; heartbeat: ReturnType<typeof setInterval> };
// Module-level, so separate service instances in one process also exclude each other.
const held = new Map<string, HeldClaim>();

export function workClaimPath(dataDir: string, key: string) {
  return path.join(dataDir, 'tmp', 'claims', `${crypto.createHash('sha256').update(key).digest('hex')}.claim`);
}

function hostBootTime(now: number) { return now - os.uptime() * 1000; }

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error: any) { return error?.code !== 'ESRCH'; }
}

/** Decides whether a claim file's owner is gone. Unknown evidence keeps the claim (fail closed) until the heartbeat window passes. */
export function isWorkClaimStale(file: string, owner: any, modifiedAtMs: number, now = Date.now()): boolean {
  const heartbeatStopped = now - modifiedAtMs > WORK_CLAIM_STALE_MS;
  if (!owner || typeof owner !== 'object' || typeof owner.token !== 'string') return heartbeatStopped;
  if (owner.instanceId === PROCESS_INSTANCE_ID) return held.get(file)?.token !== owner.token;
  const pid = Number(owner.processId);
  if (pid === process.pid) return true;
  const bootAt = Date.parse(String(owner.hostBootAt || ''));
  if (Number.isFinite(bootAt) && Math.abs(bootAt - hostBootTime(now)) > BOOT_TIME_TOLERANCE_MS) return true;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !processAlive(pid)) return true;
  return heartbeatStopped;
}

/**
 * Removes the claim file only if it still holds exactly `expectedRaw`. The rename is atomic, so a
 * claim written by another process after our read is moved aside, recognised and linked back.
 */
function removeIfUnchanged(file: string, expectedRaw: string): boolean {
  const aside = `${file}.${crypto.randomUUID()}.aside`;
  try { fs.renameSync(file, aside); }
  catch (error: any) { if (error?.code === 'ENOENT') return true; throw error; }
  let moved = '';
  try { moved = fs.readFileSync(aside, 'utf8'); } catch {}
  if (moved === expectedRaw) { fs.rmSync(aside, { force: true }); return true; }
  try { fs.linkSync(aside, file); } catch {}
  fs.rmSync(aside, { force: true });
  return false;
}

function createExclusive(file: string, temp: string, raw: string) {
  try { fs.linkSync(temp, file); return; }
  catch (error: any) { if (error?.code === 'EEXIST' || !['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(error?.code)) throw error; }
  // File systems without hard links: exclusive create, then write.
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, raw); } finally { fs.closeSync(fd); }
}

/** Returns the claim token, or null while a live owner holds the key. */
export function acquireWorkClaim(dataDir: string, key: string): string | null {
  const file = workClaimPath(dataDir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = crypto.randomUUID(); const now = Date.now();
  const raw = JSON.stringify({ key, token, processId: process.pid, instanceId: PROCESS_INSTANCE_ID, hostBootAt: new Date(hostBootTime(now)).toISOString(), claimedAt: new Date(now).toISOString() });
  const temp = `${file}.${token}.tmp`;
  fs.writeFileSync(temp, raw, { mode: 0o600, flag: 'wx' });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        createExclusive(file, temp, raw);
        const heartbeat = setInterval(() => refresh(file, token), WORK_CLAIM_HEARTBEAT_MS);
        heartbeat.unref?.();
        held.set(file, { token, raw, heartbeat });
        return token;
      } catch (error: any) { if (error?.code !== 'EEXIST') throw error; }
      let current: string; let modifiedAtMs: number;
      try { current = fs.readFileSync(file, 'utf8'); modifiedAtMs = fs.statSync(file).mtimeMs; }
      catch (error: any) { if (error?.code === 'ENOENT') continue; throw error; }
      let owner: any = null;
      try { owner = JSON.parse(current); } catch {}
      if (!isWorkClaimStale(file, owner, modifiedAtMs)) return null;
      if (!removeIfUnchanged(file, current)) return null;
    }
    return null;
  } finally { fs.rmSync(temp, { force: true }); }
}

function refresh(file: string, token: string) {
  try {
    if (JSON.parse(fs.readFileSync(file, 'utf8')).token !== token) return;
    const stamp = new Date(); fs.utimesSync(file, stamp, stamp);
  } catch {}
}

export function releaseWorkClaim(dataDir: string, key: string, token: string) {
  const file = workClaimPath(dataDir, key);
  const claim = held.get(file);
  if (!claim || claim.token !== token) return;
  clearInterval(claim.heartbeat);
  held.delete(file);
  try { removeIfUnchanged(file, claim.raw); } catch {}
}
