import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'basic-ftp';
import { S3Client } from '@aws-sdk/client-s3';
import { DatabaseService } from '../src/database/database.service';
import { StorageService } from '../src/storage/storage.service';

describe('remote copy check after upload', () => {
  let database: DatabaseService; let storage: StorageService; let directory: string; let previous: string | undefined; let file: string;
  const content = Buffer.from('-- MySQL dump\nCREATE TABLE t (id int);\n-- Dump completed\n');
  const md5 = crypto.createHash('md5').update(content).digest();
  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-remote-check-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit(); storage = new StorageService(database, {} as any);
    file = path.join(directory, 'artifact.sql'); fs.writeFileSync(file, content);
  });
  afterEach(() => { jest.restoreAllMocks(); database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  it('checks size and SHA-256 of a local copy and fails on a short copy', async () => {
    const target = { id: 'l', name: 'local', type: 'local', config: { path: path.join(directory, 'backups', 'local') } } as any;
    await expect(storage.upload(target, file, 'ok.sql', 'folder')).resolves.toMatchObject({ remoteCheck: expect.stringMatching(/size and SHA-256 matched/) });
    const copy = jest.spyOn(fs, 'copyFileSync').mockImplementation(((_from: string, to: string) => fs.writeFileSync(to, content.subarray(0, 10))) as any);
    await expect(storage.upload(target, file, 'short.sql', 'folder')).rejects.toThrow(/Remote copy check failed.*10 bytes/);
    copy.mockRestore();
  });

  it('sends Content-MD5 to S3 and compares the remote size', async () => {
    const commands: any[] = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => {
      commands.push(command);
      if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: content.length };
      return {};
    }) as any);
    const target = { id: 's3', name: 'bucket', type: 's3', config: { bucket: 'test-bucket', accessKeyId: 'k', secretAccessKey: 's' } } as any;
    await expect(storage.upload(target, file, 'backup.sql', 'f')).resolves.toMatchObject({ remoteCheck: expect.stringMatching(/size matched/) });
    expect(commands[0].input.ContentMD5).toBe(md5.toString('base64'));
    expect(commands[1].constructor.name).toBe('HeadObjectCommand');
    commands.length = 0;
    (S3Client.prototype.send as jest.Mock).mockImplementation((async (command: any) => command.constructor.name === 'HeadObjectCommand' ? { ContentLength: 3 } : {}) as any);
    await expect(storage.upload(target, file, 'backup.sql', 'f')).rejects.toThrow(/Remote copy check failed/);
  });

  it('compares the FTP remote size', async () => {
    jest.spyOn(Client.prototype, 'access').mockResolvedValue({} as any);
    jest.spyOn(Client.prototype, 'ensureDir').mockResolvedValue(undefined);
    jest.spyOn(Client.prototype, 'uploadFrom').mockResolvedValue({} as any);
    const size = jest.spyOn(Client.prototype, 'size').mockResolvedValue(content.length);
    const target = { id: 'f', name: 'ftp', type: 'ftp', config: { host: 'h', username: 'u', password: 'p', remotePath: '/b' } } as any;
    await expect(storage.upload(target, file, 'backup.sql', 'f')).resolves.toMatchObject({ remoteCheck: expect.stringMatching(/size matched/) });
    size.mockResolvedValue(1);
    await expect(storage.upload(target, file, 'backup.sql', 'f')).rejects.toThrow(/Remote copy check failed/);
  });

  it('reads the WebDAV content length with PROPFIND', async () => {
    const reported = { value: content.length };
    jest.spyOn(storage as any, 'ensureWebdavFolder').mockResolvedValue(undefined);
    const request = jest.spyOn(storage as any, 'webdavRequest').mockImplementation((async (_target: any, _url: string, options: any) => { if (typeof options.body?.destroy === 'function') { options.body.destroy(); await new Promise(resolve => options.body.once('close', resolve)); } return options.method === 'PROPFIND' ? { status: 207, body: Buffer.from(`<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop><d:getcontentlength>${reported.value}</d:getcontentlength></d:prop></d:propstat></d:response></d:multistatus>`) } : { status: 201 }; }) as any);
    const target = { id: 'w', name: 'nas', type: 'webdav', config: { url: 'https://nas.example/dav' } } as any;
    await expect(storage.upload(target, file, 'backup.sql', 'f')).resolves.toMatchObject({ remoteCheck: expect.stringMatching(/size matched/) });
    expect(request.mock.calls.some(call => (call[2] as any).method === 'PROPFIND')).toBe(true);
    reported.value = 5;
    await expect(storage.upload(target, file, 'backup.sql', 'f')).rejects.toThrow(/Remote copy check failed/);
  });

  it('compares Google Drive size and MD5 from the upload response', async () => {
    const response = { id: 'g1', size: String(content.length), md5Checksum: md5.toString('hex') };
    jest.spyOn(storage as any, 'accessToken').mockResolvedValue('token');
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(JSON.stringify(response), { status: 200 })) as any);
    const target = { id: 'g', name: 'drive', type: 'google-drive', config: { accessToken: 'x', folderId: 'root' } } as any;
    await expect(storage.upload(target, file, 'backup.sql')).resolves.toMatchObject({ location: 'gdrive://g1', remoteCheck: expect.stringMatching(/MD5 matched/) });
    expect(String(fetchMock.mock.calls[0][0])).toContain('md5Checksum');
    response.md5Checksum = 'f'.repeat(32);
    await expect(storage.upload(target, file, 'backup.sql')).rejects.toThrow(/Remote copy check failed/);
  });

  it('compares OneDrive size and SHA-256 when the provider reports it', async () => {
    const sha256 = crypto.createHash('sha256').update(content).digest('hex').toUpperCase();
    const response: any = { id: 'o1', size: content.length, file: { hashes: { sha256Hash: sha256 } } };
    jest.spyOn(storage as any, 'oneDriveFetch').mockImplementation((async () => new Response(JSON.stringify(response), { status: 201 })) as any);
    const target = { id: 'o', name: 'onedrive', type: 'onedrive', config: { accessToken: 'x' } } as any;
    await expect(storage.upload(target, file, 'backup.sql')).resolves.toMatchObject({ remoteCheck: expect.stringMatching(/size and SHA-256 matched/) });
    response.size = 2;
    await expect(storage.upload(target, file, 'backup.sql')).rejects.toThrow(/Remote copy check failed/);
  });
});
