import { ForbiddenException } from '@nestjs/common';
import { BackupController } from '../src/backup/backup.controller';
import { AuthService } from '../src/auth/auth.service';

describe('backup download access', () => {
  const request = { method: 'POST', headers: { 'x-csrf-token': 'csrf' }, raw: {} } as any;
  const build = (role: string) => {
    const auth = new AuthService({} as any);
    jest.spyOn(auth, 'getSession').mockReturnValue({ id: 's', user_id: `${role}-id`, csrf_token: 'csrf', username: role, role } as any);
    const backups = {
      startDownloadPreparation: jest.fn().mockReturnValue({ id: 'prep' }),
      takePreparedDownload: jest.fn().mockReturnValue({ runId: 'run-1', filename: 'backup.sql.gz', path: __filename, cleanup: false }),
      downloadRun: jest.fn().mockResolvedValue({ filename: 'backup.sql.gz', path: __filename, cleanup: false }),
    };
    const system = { audit: jest.fn() };
    const reply = { header: jest.fn(), type: jest.fn(), send: jest.fn((value: any) => { value?.destroy?.(); return value; }) } as any;
    return { controller: new BackupController(backups as any, auth, {} as any, system as any), backups, system, reply };
  };

  it('refuses every download route to viewers', async () => {
    const { controller, backups, system, reply } = build('viewer');
    expect(() => controller.prepareDownload(request, 'run-1')).toThrow(ForbiddenException);
    await expect(controller.preparedDownload(request, 'prep', reply)).rejects.toThrow(ForbiddenException);
    await expect(controller.download(request, 'run-1', reply)).rejects.toThrow(ForbiddenException);
    expect(backups.startDownloadPreparation).not.toHaveBeenCalled();
    expect(backups.takePreparedDownload).not.toHaveBeenCalled();
    expect(backups.downloadRun).not.toHaveBeenCalled();
    expect(system.audit).not.toHaveBeenCalled();
  });

  it.each(['operator', 'admin'])('lets %s download and audits each delivered archive', async role => {
    const { controller, system, reply } = build(role);
    controller.prepareDownload(request, 'run-1');
    await controller.preparedDownload(request, 'prep', reply);
    expect(system.audit).toHaveBeenCalledWith(`${role}-id`, 'backup.download', 'backup_run', 'run-1', { filename: 'backup.sql.gz', method: 'prepared' });
    await controller.download(request, 'run-1', reply);
    expect(system.audit).toHaveBeenCalledWith(`${role}-id`, 'backup.download', 'backup_run', 'run-1', { filename: 'backup.sql.gz', method: 'direct' });
    expect(system.audit).toHaveBeenCalledTimes(2);
  });
});
