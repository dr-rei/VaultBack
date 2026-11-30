import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import nodemailer from 'nodemailer';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';
import { NotificationOutboxService } from '../src/system/notification-outbox.service';
import { buildNotificationRequest, NotificationDeliveryError } from '../src/system/notification-adapters';
import { assertSafeWebhookUrl, classifyNotificationAddress, guardedNotificationLookup, notificationDns, validateWebhookDestination } from '../src/system/notification-url-guard';
import { alertErrorCode, redactAlertText } from '../src/system/alert-redaction';

type Captured = { options: any; body: string };

function fakeHttps(status: number, captured: Captured[], responseBody = '') {
  return jest.spyOn(https, 'request').mockImplementation(((options: any, callback: any) => {
    const request: any = new EventEmitter();
    const chunks: Buffer[] = [];
    request.write = (chunk: any) => { chunks.push(Buffer.from(chunk)); return true; };
    request.setTimeout = () => request;
    request.destroy = (error?: Error) => { if (error) request.emit('error', error); return request; };
    request.end = (chunk?: any) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      captured.push({ options, body: Buffer.concat(chunks).toString('utf8') });
      const response: any = new PassThrough();
      response.statusCode = status;
      response.headers = status >= 300 && status < 400 ? { location: 'https://169.254.169.254/latest/meta-data' } : {};
      setImmediate(() => { callback(response); response.end(responseBody); });
      return request;
    };
    return request;
  }) as any);
}

describe('notification adapters', () => {
  let database: DatabaseService; let system: SystemService; let directory: string; let previous: string | undefined; let previousOverride: string | undefined;
  let lookup: jest.SpyInstance;
  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousOverride = process.env.NOTIFICATION_ALLOW_PRIVATE_TARGETS;
    delete process.env.NOTIFICATION_ALLOW_PRIVATE_TARGETS;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-notify-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit(); system = new SystemService(database, {} as any);
    lookup = jest.spyOn(notificationDns, 'lookup').mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await database.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    if (previousOverride === undefined) delete process.env.NOTIFICATION_ALLOW_PRIVATE_TARGETS; else process.env.NOTIFICATION_ALLOW_PRIVATE_TARGETS = previousOverride;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('SSRF guard', () => {
    it('classifies loopback, private, link-local and mapped addresses', () => {
      expect(classifyNotificationAddress('8.8.8.8')).toBe('public');
      expect(classifyNotificationAddress('2606:4700::1111')).toBe('public');
      for (const address of ['10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', 'fd00::1', '127.0.0.1', '::1']) expect(classifyNotificationAddress(address)).toBe('private');
      for (const address of ['169.254.169.254', 'fe80::1', '0.0.0.0', '::', '224.0.0.1', 'ff02::1', '255.255.255.255']) expect(classifyNotificationAddress(address)).toBe('blocked');
      expect(classifyNotificationAddress('::ffff:10.0.0.1')).toBe('private');
      expect(classifyNotificationAddress('::ffff:169.254.169.254')).toBe('blocked');
      expect(classifyNotificationAddress('not-an-ip')).toBe('blocked');
    });
    it('rejects plain HTTP, embedded credentials, loopback names and private literals without the override', () => {
      expect(() => assertSafeWebhookUrl('http://hooks.example.com/x')).toThrow(NotificationDeliveryError);
      expect(() => assertSafeWebhookUrl('https://user:pass@hooks.example.com/x')).toThrow(/credentials/);
      for (const url of ['https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.0.0.8/x', 'https://169.254.169.254/x', 'https://metadata.google.internal/x']) expect(() => assertSafeWebhookUrl(url)).toThrow(NotificationDeliveryError);
      expect(assertSafeWebhookUrl('https://hooks.example.com/x').hostname).toBe('hooks.example.com');
    });
    it('checks every resolved address and allows intranet targets only with the override', async () => {
      lookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }]);
      await expect(validateWebhookDestination('https://hooks.example.com/x')).rejects.toMatchObject({ code: 'blocked_address' });
      process.env.NOTIFICATION_ALLOW_PRIVATE_TARGETS = 'true';
      await expect(validateWebhookDestination('https://hooks.example.com/x')).resolves.toBeDefined();
      expect(() => assertSafeWebhookUrl('https://10.0.0.8/x')).not.toThrow();
      lookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
      await expect(validateWebhookDestination('https://hooks.example.com/x')).rejects.toMatchObject({ code: 'blocked_address' });
      lookup.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND hooks.example.com'), { code: 'ENOTFOUND' }));
      await expect(validateWebhookDestination('https://hooks.example.com/x')).rejects.toMatchObject({ code: 'dns_failed', message: 'Notification destination host could not be resolved' });
    });
    it('guards the connection-time lookup so DNS rebinding cannot reach a private address', async () => {
      lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
      const error = await new Promise<any>(resolve => guardedNotificationLookup('hooks.example.com', { all: true }, (err: any) => resolve(err)));
      expect(error).toMatchObject({ code: 'blocked_address' });
      lookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
      const single = await new Promise<any[]>(resolve => guardedNotificationLookup('hooks.example.com', {}, (...args: any[]) => resolve(args)));
      expect(single).toEqual([null, '93.184.215.14', 4]);
    });
  });

  describe('provider payloads', () => {
    const message = 'VaultBack backup failed: nightly <db> & co';
    it('builds Discord, Slack, Teams, generic and Telegram requests with their own format and timeout', () => {
      const discord = buildNotificationRequest({ provider: 'discord', webhookUrl: 'https://discord.com/api/webhooks/1/abc', webhookToken: 'ignored' }, 'backup_failed', message);
      expect(discord).toMatchObject({ kind: 'http', url: 'https://discord.com/api/webhooks/1/abc', timeoutMs: 10000, headers: { 'content-type': 'application/json' } });
      expect(discord.kind === 'http' && discord.headers.authorization).toBeUndefined();
      expect(JSON.parse((discord as any).body)).toEqual({ content: `**Backup failed**\n${message}`, allowed_mentions: { parse: [] } });

      const slack = buildNotificationRequest({ provider: 'slack', webhookUrl: 'https://hooks.slack.com/services/T/B/x', webhookToken: 'ignored' }, 'backup_failed', message) as any;
      expect(slack).toMatchObject({ url: 'https://hooks.slack.com/services/T/B/x', timeoutMs: 10000 });
      expect(slack.headers.authorization).toBeUndefined();
      expect(JSON.parse(slack.body)).toEqual({ text: '*Backup failed*\nVaultBack backup failed: nightly &lt;db&gt; &amp; co' });

      const teams = buildNotificationRequest({ provider: 'teams', webhookUrl: 'https://example.webhook.office.com/webhookb2/x' }, 'backup_failed', message) as any;
      expect(teams).toMatchObject({ url: 'https://example.webhook.office.com/webhookb2/x', timeoutMs: 15000 });
      const card = JSON.parse(teams.body);
      expect(card.type).toBe('message');
      expect(card.attachments[0].contentType).toBe('application/vnd.microsoft.card.adaptive');
      expect(card.attachments[0].content).toMatchObject({ type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: 'Backup failed', weight: 'Bolder', wrap: true }, { type: 'TextBlock', text: message, wrap: true }] });

      const generic = buildNotificationRequest({ provider: 'generic', webhookUrl: 'https://alerts.example.com/hook', webhookToken: 'tok-123' }, 'backup_failed', message) as any;
      expect(generic).toMatchObject({ url: 'https://alerts.example.com/hook', timeoutMs: 10000, headers: { 'content-type': 'application/json', authorization: 'Bearer tok-123' } });
      expect(JSON.parse(generic.body)).toEqual({ event: 'backup_failed', title: 'Backup failed', message, service: 'vaultback' });

      const telegram = buildNotificationRequest({ provider: 'telegram', botToken: '123:ABC', chatId: '-100', webhookToken: 'ignored' }, 'backup_failed', message) as any;
      expect(telegram).toMatchObject({ url: 'https://api.telegram.org/bot123%3AABC/sendMessage', timeoutMs: 10000 });
      expect(telegram.headers.authorization).toBeUndefined();
      expect(JSON.parse(telegram.body)).toEqual({ chat_id: '-100', text: `Backup failed\n${message}`, disable_web_page_preview: true });
    });
    it('builds SMTP messages with the chosen TLS mode', () => {
      const smtp = { host: 'smtp.example.com', port: 587, security: 'starttls', username: 'mailer', password: 'pw', from: 'vaultback@example.com', to: 'ops@example.com, dba@example.com' };
      const email = buildNotificationRequest({ provider: 'email', smtp }, 'backup_failed', message) as any;
      expect(email.kind).toBe('email');
      expect(email.transport).toMatchObject({ host: 'smtp.example.com', port: 587, secure: false, requireTLS: true, ignoreTLS: false, auth: { user: 'mailer', pass: 'pw' }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000 });
      expect(email.mail).toEqual({ from: 'vaultback@example.com', to: ['ops@example.com', 'dba@example.com'], subject: 'VaultBack: Backup failed', text: message });
      expect((buildNotificationRequest({ provider: 'email', smtp: { ...smtp, security: 'tls', port: 465 } }, 'backup_failed', message) as any).transport).toMatchObject({ secure: true, requireTLS: false });
      expect((buildNotificationRequest({ provider: 'email', smtp: { ...smtp, security: 'none', username: '', password: '' } }, 'backup_failed', message) as any).transport).toMatchObject({ secure: false, ignoreTLS: true, auth: undefined });
    });
    it('rejects unknown providers instead of falling back to Discord', () => {
      expect(() => buildNotificationRequest({ provider: 'pagerduty', webhookUrl: 'https://x.example.com' }, 'backup_failed', 'x')).toThrow(expect.objectContaining({ code: 'unsupported_provider' }));
    });
  });

  describe('settings', () => {
    it('rejects unknown providers, private webhooks and credentials over plain SMTP', async () => {
      await expect(system.saveNotificationSettings({ enabled: true, provider: 'pagerduty', webhookUrl: 'https://x.example.com' })).rejects.toThrow(/Unsupported notification provider/);
      lookup.mockResolvedValue([{ address: '192.168.1.10', family: 4 }]);
      await expect(system.saveNotificationSettings({ enabled: true, provider: 'slack', webhookUrl: 'https://hooks.example.com/x' })).rejects.toThrow(/private, loopback or link-local/);
      await expect(system.saveNotificationSettings({ enabled: true, provider: 'email', smtp: { host: 'smtp.example.com', port: 25, security: 'none', username: 'u', password: 'p', from: 'a@example.com', to: 'b@example.com' } })).rejects.toThrow(/TLS/);
      await expect(system.saveNotificationSettings({ enabled: true, provider: 'email', smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', from: 'a@example.com', to: 'bad\r\nBcc: x@example.com' } })).rejects.toThrow(/recipient/);
    });
    it('stores the SMTP password encrypted, never returns secrets and keeps them when left blank', async () => {
      const result = await system.saveNotificationSettings({ enabled: true, provider: 'email', smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', username: 'mailer', password: 'smtp-secret-pw', from: 'vaultback@example.com', to: 'ops@example.com' } });
      expect(JSON.stringify(result)).not.toContain('smtp-secret-pw');
      expect(result.smtp).toMatchObject({ host: 'smtp.example.com', port: 587, security: 'starttls', username: 'mailer', from: 'vaultback@example.com', to: 'ops@example.com', passwordConfigured: true });
      const raw = (database.db.prepare("SELECT value FROM app_settings WHERE key='notification_settings'").get() as any).value;
      expect(raw).not.toContain('smtp-secret-pw'); expect(raw).not.toContain('smtp.example.com');
      await system.saveNotificationSettings({ enabled: true, provider: 'email', smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', username: 'mailer', from: 'vaultback@example.com', to: 'ops@example.com' } });
      expect(database.decrypt<any>((database.db.prepare("SELECT value FROM app_settings WHERE key='notification_settings'").get() as any).value).smtp.password).toBe('smtp-secret-pw');
    });
    it('keeps the saved webhook URL when the field is left blank and drops the removed backup_retry preference', async () => {
      await system.saveNotificationSettings({ enabled: true, provider: 'slack', webhookUrl: 'https://hooks.slack.com/services/T/B/x' });
      const saved = await system.saveNotificationSettings({ enabled: true, provider: 'slack', events: { backup_success: true } });
      expect(saved).toMatchObject({ provider: 'slack', webhookConfigured: true });
      expect((saved.events as any).backup_retry).toBeUndefined();
      database.db.prepare("UPDATE app_settings SET value=? WHERE key='notification_settings'").run(database.encrypt({ enabled: true, provider: 'discord', webhookUrl: 'https://discord.com/x', events: { backup_retry: true } }));
      expect((system.getNotificationSettings().events as any).backup_retry).toBeUndefined();
    });
  });

  describe('delivery', () => {
    it('posts each HTTP provider through the guarded transport without following redirects', async () => {
      const captured: Captured[] = []; fakeHttps(204, captured);
      for (const [provider, extra] of [['slack', {}], ['teams', {}], ['discord', {}], ['generic', { webhookToken: 'tok-1' }]] as const) {
        await system.saveNotificationSettings({ enabled: true, provider, webhookUrl: `https://${provider}.example.com/hook?key=abc`, ...extra });
        await system.sendNotification('backup_failed', 'failure');
      }
      expect(captured.map(item => [item.options.hostname, item.options.path, item.options.method])).toEqual([
        ['slack.example.com', '/hook?key=abc', 'POST'], ['teams.example.com', '/hook?key=abc', 'POST'], ['discord.example.com', '/hook?key=abc', 'POST'], ['generic.example.com', '/hook?key=abc', 'POST']
      ]);
      expect(captured.every(item => item.options.lookup === guardedNotificationLookup)).toBe(true);
      expect(captured.slice(0, 3).every(item => item.options.headers.authorization === undefined)).toBe(true);
      expect(captured[3].options.headers.authorization).toBe('Bearer tok-1');
      expect(JSON.parse(captured[0].body)).toEqual({ text: '*Backup failed*\nfailure' });

      jest.restoreAllMocks(); jest.spyOn(notificationDns, 'lookup').mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
      const redirected: Captured[] = []; const request = fakeHttps(302, redirected);
      await expect(system.sendNotification('backup_failed', 'failure')).rejects.toMatchObject({ message: 'Notification provider returned HTTP 302', code: 'http_302' });
      expect(request).toHaveBeenCalledTimes(1);
    });
    it('refuses to send to a host that now resolves to a private address', async () => {
      await system.saveNotificationSettings({ enabled: true, provider: 'generic', webhookUrl: 'https://alerts.example.com/hook' });
      database.db.prepare("UPDATE app_settings SET value=? WHERE key='notification_settings'").run(database.encrypt({ enabled: true, provider: 'generic', webhookUrl: 'https://10.0.0.9/hook' }));
      const request = jest.spyOn(https, 'request');
      await expect(system.sendNotification('backup_failed', 'x')).rejects.toMatchObject({ code: 'blocked_address' });
      expect(request).not.toHaveBeenCalled();
    });
    it('sends email through nodemailer with the saved transport settings', async () => {
      const sendMail = jest.fn().mockResolvedValue({ messageId: '1' }); const close = jest.fn();
      const create = jest.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail, close } as any);
      await system.saveNotificationSettings({ enabled: true, provider: 'email', smtp: { host: 'smtp.example.com', port: 465, security: 'tls', username: 'mailer', password: 'pw', from: 'vaultback@example.com', to: 'ops@example.com' } });
      await system.sendNotification('backup_failed', 'failure');
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.example.com', port: 465, secure: true, auth: { user: 'mailer', pass: 'pw' } }));
      expect(sendMail).toHaveBeenCalledWith({ from: 'vaultback@example.com', to: ['ops@example.com'], subject: 'VaultBack: Backup failed', text: 'failure' });
      expect(close).toHaveBeenCalled();
    });
    it('replaces provider error text with a fixed message and a code', async () => {
      const sendMail = jest.fn().mockRejectedValue(Object.assign(new Error('Invalid login: 535 user mailer password pw https://smtp.example.com'), { code: 'EAUTH' }));
      jest.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail, close: jest.fn() } as any);
      await system.saveNotificationSettings({ enabled: true, provider: 'email', smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', username: 'mailer', password: 'pw', from: 'vaultback@example.com', to: 'ops@example.com' } });
      const error: any = await system.sendNotification('backup_failed', 'x').catch(e => e);
      expect(error).toBeInstanceOf(NotificationDeliveryError);
      expect(error.message).toBe('Notification delivery failed (EAUTH)');
      expect(error.message).not.toContain('pw');
    });
    it('sends a test notification through the same path even while alerts are disabled', async () => {
      const captured: Captured[] = []; fakeHttps(200, captured);
      await system.saveNotificationSettings({ enabled: false, provider: 'generic', webhookUrl: 'https://alerts.example.com/hook', webhookToken: 'tok-2' });
      await expect(system.sendTestNotification()).resolves.toMatchObject({ ok: true, provider: 'generic' });
      expect(JSON.parse(captured[0].body)).toMatchObject({ event: 'test', title: 'Test notification', service: 'vaultback' });
      expect(captured[0].options.headers.authorization).toBe('Bearer tok-2');
    });
    it('redacts URLs and tokens from any alert text before it leaves the host', async () => {
      const captured: Captured[] = []; fakeHttps(200, captured);
      await system.saveNotificationSettings({ enabled: true, provider: 'generic', webhookUrl: 'https://alerts.example.com/hook' });
      await system.sendNotification('storage_failed', 'failed at https://bucket.s3.example.com/x?X-Amz-Signature=abc with token=sekrit and Bearer abc.def');
      const text = JSON.parse(captured[0].body).message;
      expect(text).not.toMatch(/s3\.example|abc|sekrit/);
      expect(text).toContain('[redacted URL]');
    });
  });

  describe('cooldown', () => {
    // notifyOnce records into the Notification outbox; the outbox retries a failed send and the cooldown
    // starts only after delivery. test/notification-routing.spec.ts covers the pending and delivered states.
    it('retries a failed cooldown alert through the outbox and starts the cooldown after a success', async () => {
      const outbox = new NotificationOutboxService(database, system);
      await system.saveNotificationSettings({ enabled: true, provider: 'generic', webhookUrl: 'https://alerts.example.com/hook' });
      const send = jest.spyOn(system, 'sendNotification').mockRejectedValueOnce(new NotificationDeliveryError('http_500', 'Notification provider returned HTTP 500')).mockResolvedValue();
      expect(system.notifyOnce('storage_failed', 'target-1', 'down')).toBe(true);
      await outbox.deliverDue(new Date(Date.now() + 1000));
      await outbox.deliverDue(new Date(Date.now() + 2 * 60000));
      expect(send).toHaveBeenCalledTimes(2);
      expect(system.notifyOnce('storage_failed', 'target-1', 'down')).toBe(false);
      await outbox.stop();
    });
    it('does not start the cooldown while notifications are disabled', async () => {
      await system.saveNotificationSettings({ enabled: false, provider: 'generic', webhookUrl: 'https://alerts.example.com/hook' });
      expect(system.notifyOnce('storage_failed', 'target-1', 'down')).toBe(false);
      await system.saveNotificationSettings({ enabled: true, provider: 'generic' });
      expect(system.notifyOnce('storage_failed', 'target-1', 'down')).toBe(true);
    });
  });

  describe('outbox evidence', () => {
    it('persists the adapter-owned safe message and code', async () => {
      const outbox = new NotificationOutboxService(database, system);
      await system.saveNotificationSettings({ enabled: true, provider: 'generic', webhookUrl: 'https://alerts.example.com/hook' });
      jest.spyOn(system, 'sendNotification').mockRejectedValue(new NotificationDeliveryError('blocked_address', 'Notification destination resolves to a blocked address'));
      outbox.record({ eventId: 'blocked', kind: 'first_failure', pairs: [], message: 'failure' });
      await outbox.deliverDue(new Date(Date.now() + 1000)); await outbox.stop();
      expect(outbox.list()[0]).toMatchObject({ status: 'pending', attempts: 1, lastError: 'Notification destination resolves to a blocked address' });
    });
  });

  describe('alert redaction helpers', () => {
    it('keeps only a safe error code and strips secrets', () => {
      expect(alertErrorCode(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe('ECONNREFUSED');
      expect(alertErrorCode(Object.assign(new Error('x'), { name: 'AccessDenied' }))).toBe('AccessDenied');
      expect(alertErrorCode(new Error('https://user:pw@host/'))).toBe('UNKNOWN');
      expect(alertErrorCode({ code: 'https://evil/?token=1' })).toBe('UNKNOWN');
      expect(redactAlertText('see sftp://u:p@h/x password=hunter2 bot123456:AAH-token Authorization: Basic dXNlcg==')).toBe('see [redacted URL] password=[redacted] [redacted token] Authorization: Basic [redacted]');
    });
  });
});
