import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireWorkClaim, PROCESS_INSTANCE_ID, releaseWorkClaim, workClaimPath, WORK_CLAIM_STALE_MS } from '../src/backup/work-claim';

describe('work claims (PITR capture liveness)', () => {
  let dataDir: string;
  const key = 'pitr:connection';

  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-claim-')); });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  function bootAt(offsetMs = 0) { return new Date(Date.now() - os.uptime() * 1000 + offsetMs).toISOString(); }
  function plant(owner: Record<string, unknown>, ageMs = 0) {
    const file = workClaimPath(dataDir, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ key, token: 'foreign-token', claimedAt: new Date().toISOString(), ...owner }));
    if (ageMs) { const stamp = new Date(Date.now() - ageMs); fs.utimesSync(file, stamp, stamp); }
    return file;
  }
  function ownerToken(file: string) { return JSON.parse(fs.readFileSync(file, 'utf8')).token; }

  it('holds a claim exclusively in this process and releases it', () => {
    const token = acquireWorkClaim(dataDir, key);
    expect(token).toEqual(expect.any(String));
    expect(acquireWorkClaim(dataDir, key)).toBeNull();
    const owner = JSON.parse(fs.readFileSync(workClaimPath(dataDir, key), 'utf8'));
    expect(owner).toMatchObject({ key, token, processId: process.pid, instanceId: PROCESS_INSTANCE_ID, hostBootAt: expect.any(String) });
    releaseWorkClaim(dataDir, key, 'not-the-owner');
    expect(fs.existsSync(workClaimPath(dataDir, key))).toBe(true);
    releaseWorkClaim(dataDir, key, token!);
    expect(fs.existsSync(workClaimPath(dataDir, key))).toBe(false);
    const again = acquireWorkClaim(dataDir, key);
    expect(again).toEqual(expect.any(String));
    releaseWorkClaim(dataDir, key, again!);
  });

  it('takes over a claim left by an earlier run that had the same (reused) PID', () => {
    const file = plant({ processId: process.pid, instanceId: 'earlier-process-run', hostBootAt: bootAt() });
    const token = acquireWorkClaim(dataDir, key);
    expect(token).toEqual(expect.any(String));
    expect(ownerToken(file)).toBe(token);
    releaseWorkClaim(dataDir, key, token!);
  });

  it('takes over a claim written before the host rebooted even when its PID is alive again', () => {
    const file = plant({ processId: process.ppid, instanceId: 'before-reboot', hostBootAt: bootAt(-6 * 3600000) });
    const token = acquireWorkClaim(dataDir, key);
    expect(ownerToken(file)).toBe(token);
    releaseWorkClaim(dataDir, key, token!);
  });

  it('keeps a live owner with a current heartbeat and takes over when the heartbeat stops', () => {
    // process.ppid is alive. A fresh heartbeat means a real owner; a stale one means the PID was reused.
    plant({ processId: process.ppid, instanceId: 'other-process', hostBootAt: bootAt() });
    expect(acquireWorkClaim(dataDir, key)).toBeNull();
    const file = plant({ processId: process.ppid, instanceId: 'other-process', hostBootAt: bootAt() }, WORK_CLAIM_STALE_MS + 5000);
    const token = acquireWorkClaim(dataDir, key);
    expect(ownerToken(file)).toBe(token);
    releaseWorkClaim(dataDir, key, token!);
  });

  it('takes over the claim of a dead process', () => {
    const file = plant({ processId: 999999, instanceId: 'dead-process', hostBootAt: bootAt() });
    jest.spyOn(process, 'kill').mockImplementation(((pid: number) => { if (pid === 999999) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); return true; }) as any);
    const token = acquireWorkClaim(dataDir, key);
    expect(ownerToken(file)).toBe(token);
    releaseWorkClaim(dataDir, key, token!);
  });

  it('treats an unreadable claim as busy until it is older than the heartbeat window', () => {
    const file = workClaimPath(dataDir, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(acquireWorkClaim(dataDir, key)).toBeNull();
    const stamp = new Date(Date.now() - WORK_CLAIM_STALE_MS - 5000); fs.utimesSync(file, stamp, stamp);
    const token = acquireWorkClaim(dataDir, key);
    expect(ownerToken(file)).toBe(token);
    releaseWorkClaim(dataDir, key, token!);
  });

  it('does not delete a claim another process took over between the stale read and the takeover', () => {
    const file = plant({ processId: process.pid, instanceId: 'earlier-process-run', hostBootAt: bootAt() });
    const winner = JSON.stringify({ key, token: 'winner-token', processId: process.ppid, instanceId: 'winner', hostBootAt: bootAt(), claimedAt: new Date().toISOString() });
    const rename = fs.renameSync;
    let raced = false;
    jest.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      // Another process completes its own takeover just before ours moves the claim.
      if (!raced && String(from) === file) { raced = true; fs.writeFileSync(file, winner); }
      return rename(from, to);
    }) as any);
    expect(acquireWorkClaim(dataDir, key)).toBeNull();
    expect(raced).toBe(true);
    expect(ownerToken(file)).toBe('winner-token');
    expect(fs.readdirSync(path.dirname(file)).filter(name => name !== path.basename(file))).toEqual([]);
  });

  it('refreshes the heartbeat while held and only for its own claim', () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const token = acquireWorkClaim(dataDir, key)!;
    const file = workClaimPath(dataDir, key);
    const old = new Date(Date.now() - 60000); fs.utimesSync(file, old, old);
    jest.advanceTimersByTime(31000);
    expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(30000);
    releaseWorkClaim(dataDir, key, token);
    expect(fs.existsSync(file)).toBe(false);
  });
});
