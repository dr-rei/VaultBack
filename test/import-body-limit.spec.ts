import 'reflect-metadata';
import { Body, Controller, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { applyImportBodyLimit, DEFAULT_IMPORT_BODY_LIMIT_MB, importBodyLimitBytes } from '../src/common/import-body-limit';

@Controller('api/settings')
class ProbeController {
  @Post('import/full') importFull(@Body() body: any) { return { size: String(body?.package?.ciphertext || '').length }; }
  @Post('notifications') other(@Body() body: any) { return { size: String(body?.value || '').length }; }
}

describe('full import body limit', () => {
  let app: NestFastifyApplication; let previous: string | undefined;
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    applyImportBodyLimit(app.getHttpAdapter().getInstance(), 4 * 1024 * 1024);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => { previous = process.env.IMPORT_BODY_LIMIT_MB; });
  afterEach(() => { if (previous === undefined) delete process.env.IMPORT_BODY_LIMIT_MB; else process.env.IMPORT_BODY_LIMIT_MB = previous; });

  const twoMiB = 'a'.repeat(2 * 1024 * 1024);
  const post = (url: string, payload: unknown) => app.getHttpAdapter().getInstance().inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

  it('accepts a package larger than the 1 MiB default on the full import route', async () => {
    const response = await post('/api/settings/import/full', { package: { ciphertext: twoMiB }, password: 'x' });
    expect(response.statusCode).toBe(201);
    expect(JSON.parse(response.body).size).toBe(twoMiB.length);
  });

  it('keeps the default limit on every other route', async () => {
    const response = await post('/api/settings/notifications', { value: twoMiB });
    expect(response.statusCode).toBe(413);
  });

  it('still rejects a package above the import limit', async () => {
    const response = await post('/api/settings/import/full', { package: { ciphertext: 'a'.repeat(5 * 1024 * 1024) } });
    expect(response.statusCode).toBe(413);
  });

  it('reads IMPORT_BODY_LIMIT_MB with a 256 MB default', () => {
    delete process.env.IMPORT_BODY_LIMIT_MB;
    expect(importBodyLimitBytes()).toBe(DEFAULT_IMPORT_BODY_LIMIT_MB * 1024 * 1024);
    expect(DEFAULT_IMPORT_BODY_LIMIT_MB).toBe(256);
    process.env.IMPORT_BODY_LIMIT_MB = '64';
    expect(importBodyLimitBytes()).toBe(64 * 1024 * 1024);
    process.env.IMPORT_BODY_LIMIT_MB = 'nonsense';
    expect(importBodyLimitBytes()).toBe(256 * 1024 * 1024);
  });
});

describe('full import body limit gate', () => {
  let app: NestFastifyApplication; let handled = 0;
  @Controller('api/settings')
  class GatedController { @Post('import/full') importFull() { handled += 1; return { ok: true }; } }
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [GatedController] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    applyImportBodyLimit(app.getHttpAdapter().getInstance(), 4 * 1024 * 1024, request => request.headers['x-test-admin'] === 'yes' ? null : { statusCode: 401, message: 'Login required' });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => { await app.close(); });

  it('rejects an unauthorized request before reading the large body', async () => {
    const payload = JSON.stringify({ package: { ciphertext: 'a'.repeat(2 * 1024 * 1024) } });
    const denied = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/api/settings/import/full', headers: { 'content-type': 'application/json' }, payload });
    expect(denied.statusCode).toBe(401);
    expect(handled).toBe(0);
    const allowed = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/api/settings/import/full', headers: { 'content-type': 'application/json', 'x-test-admin': 'yes' }, payload });
    expect(allowed.statusCode).toBe(201);
    expect(handled).toBe(1);
  });
});
