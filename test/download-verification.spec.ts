import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseService } from '../src/database/database.service';
import { BackupService } from '../src/backup/backup.service';
import { BackupController } from '../src/backup/backup.controller';
import { AuthService } from '../src/auth/auth.service';

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');

describe('download verification labelling', () => {
  let database: DatabaseService; let directory: string; let previous: string | undefined; let file: string; let backups: BackupService;
  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-download-verify-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit();
    file = path.join(directory, 'artifact.sql'); fs.writeFileSync(file, '-- MySQL dump\n-- Dump completed\n');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); const now = database.now(); const db = database.db;
    db.prepare('INSERT INTO database_connections(id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c', 'source', 'mysql', 'localhost', 3306, 'u', 'encrypted', 'db', now);
    db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s', 's', 'local', 'encrypted', now);
    db.prepare('INSERT INTO backup_jobs(id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,created_at) VALUES (?,?,?,?,?,?,?)').run('j', 'job', 'c', 's', '0 0 * * *', 'backup', now);
    for (const [id, status] of [['verified-run', 'passed'], ['header-run', 'header-readable'], ['legacy-run', null]]) db.prepare('INSERT INTO backup_runs(id,job_id,status,started_at,finished_at,filename,sha256,storage_target_id,verification_status) VALUES (?,?,?,?,?,?,?,?,?)').run(id, 'j', 'success', now, now, 'artifact.sql', sha, 's', status);
    const storage = { get: () => ({ id: 's', type: 'local', config: {} }), download: async () => ({ path: file, cleanup: false }) };
    backups = new BackupService(database, storage as any, {} as any, { publishToUser: jest.fn() } as any);
  });
  afterEach(() => { database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  it('reports verified only when the checksum matched and the archive check passed', async () => {
    await expect(backups.downloadRun('verified-run')).resolves.toMatchObject({ verification: 'verified', archiveCheck: 'passed' });
    await expect(backups.downloadRun('header-run')).resolves.toMatchObject({ verification: 'unverified', archiveCheck: 'header-readable' });
    await expect(backups.downloadRun('legacy-run')).resolves.toMatchObject({ verification: 'unverified', archiveCheck: 'none' });
  });

  it('carries the verification through a prepared download', async () => {
    const status = backups.startDownloadPreparation('header-run', 'u1');
    expect(status).toMatchObject({ verification: 'unverified', archiveCheck: 'header-readable' });
    for (let i = 0; i < 50 && backups.getDownloadPreparation(status.id, 'u1').state !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(backups.takePreparedDownload(status.id, 'u1')).toMatchObject({ verification: 'unverified', archiveCheck: 'header-readable' });
  });

  it('sends the verification response headers on both download routes', async () => {
    const auth = new AuthService({} as any);
    jest.spyOn(auth, 'getSession').mockReturnValue({ id: 's', user_id: 'op', csrf_token: 'csrf', username: 'op', role: 'operator' } as any);
    const service = {
      takePreparedDownload: jest.fn().mockReturnValue({ runId: 'r', filename: 'a.sql', path: __filename, cleanup: false, verification: 'unverified', archiveCheck: 'header-readable' }),
      downloadRun: jest.fn().mockResolvedValue({ filename: 'a.sql', path: __filename, cleanup: false, verification: 'verified', archiveCheck: 'passed' })
    };
    const controller = new BackupController(service as any, auth, {} as any, { audit: jest.fn() } as any);
    const request = { method: 'GET', headers: {}, raw: {} } as any;
    const reply = () => ({ header: jest.fn(), type: jest.fn(), send: jest.fn((value: any) => { value?.destroy?.(); return value; }) }) as any;
    const prepared = reply(); await controller.preparedDownload(request, 'prep', prepared);
    expect(prepared.header).toHaveBeenCalledWith('X-VaultBack-Verification', 'unverified');
    expect(prepared.header).toHaveBeenCalledWith('X-VaultBack-Archive-Check', 'header-readable');
    const direct = reply(); await controller.download(request, 'r', direct);
    expect(direct.header).toHaveBeenCalledWith('X-VaultBack-Verification', 'verified');
  });

  it('labels runs without a passed archive check as Unverified in the run list', () => {
    const table = { innerHTML: '' };
    const context = vm.createContext({
      state: { role: 'operator', pageData: { runs: [{ id: 'a', jobName: 'N', status: 'success', filename: 'a.sql', verificationStatus: 'passed' }, { id: 'b', jobName: 'N', status: 'success', filename: 'b.sql', verificationStatus: 'header-readable' }] } },
      $: (selector: string) => (selector === '#view-runs' ? { querySelector: () => null } : table),
      esc: String, fmtDate: String, fmtBytes: String, collectionControls: () => {}, renderCollectionPagination: () => {}
    });
    const helper = app.indexOf('function archiveCheckLabel(');
    expect(helper).toBeGreaterThan(-1);
    vm.runInContext(app.slice(helper, app.indexOf('\n', helper)), context);
    const start = app.indexOf('function renderRuns() {');
    vm.runInContext(app.slice(start, app.indexOf('\n', start)), context);
    vm.runInContext('renderRuns()', context);
    const rows = table.innerHTML.split('</tr>');
    expect(rows[0]).toContain('Archive verified');
    expect(rows[0]).not.toContain('Unverified');
    expect(rows[1]).toContain('Unverified');
    expect(rows[1]).toContain('Header readable');
  });

  it('warns after a download whose response is marked unverified', () => {
    const start = app.indexOf('async function downloadRunArtifact(');
    const body = app.slice(start, app.indexOf('\n}\n', start));
    expect(body).toContain("response.headers.get('x-vaultback-verification')");
    expect(body).toContain('Unverified');
  });
});
