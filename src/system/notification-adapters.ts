import https from 'node:https';
import nodemailer from 'nodemailer';
import { alertErrorCode } from './alert-redaction';
import { NotificationDeliveryError } from './notification-errors';
import { assertSafeWebhookUrl, guardedNotificationLookup } from './notification-url-guard';

export { NotificationDeliveryError } from './notification-errors';

/** Supported notification providers. Anything else is rejected; nothing falls back to Discord. */
export const NOTIFICATION_PROVIDERS = ['email', 'slack', 'teams', 'discord', 'generic', 'telegram'] as const;
export type NotificationProvider = typeof NOTIFICATION_PROVIDERS[number];
export const SMTP_SECURITY_MODES = ['tls', 'starttls', 'none'] as const;
export type SmtpSecurity = typeof SMTP_SECURITY_MODES[number];

export type SmtpSettings = { host: string; port: number; security: SmtpSecurity; username?: string; password?: string; from: string; to: string };
export type ProviderSettings = { provider?: string; webhookUrl?: string; webhookToken?: string; botToken?: string; chatId?: string; smtp?: { host?: string; port?: number; security?: string; username?: string; password?: string; from?: string; to?: string } };

export type HttpNotificationRequest = { kind: 'http'; url: string; headers: Record<string, string>; body: string; timeoutMs: number };
export type EmailNotificationRequest = { kind: 'email'; transport: Record<string, unknown>; mail: { from: string; to: string[]; subject: string; text: string } };
export type NotificationRequest = HttpNotificationRequest | EmailNotificationRequest;

// Per-provider limits. Teams workflows (Power Automate) answer more slowly than chat webhooks.
const HTTP_TIMEOUT_MS: Record<Exclude<NotificationProvider, 'email'>, number> = { slack: 10000, teams: 15000, discord: 10000, generic: 10000, telegram: 10000 };
const MESSAGE_LIMIT: Record<NotificationProvider, number> = { email: 20000, slack: 3500, teams: 8000, discord: 1900, generic: 8000, telegram: 3900 };

const EVENT_TITLES: Record<string, string> = {
  test: 'Test notification',
  backup_success: 'Backup succeeded',
  backup_failed: 'Backup failed',
  backup_recovered: 'Backup recovered',
  backup_missed_start: 'Scheduled work missed its start',
  backup_long_running: 'Long-running backup',
  backup_stale: 'Verified protection is stale',
  storage_failed: 'Storage target unavailable',
  capacity_warning: 'Storage capacity warning'
};

export function notificationTitle(event: string) {
  return EVENT_TITLES[event] || String(event || 'Notification').replace(/_/g, ' ').replace(/^./, letter => letter.toUpperCase()).slice(0, 80);
}

export function isNotificationProvider(value: unknown): value is NotificationProvider {
  return typeof value === 'string' && (NOTIFICATION_PROVIDERS as readonly string[]).includes(value);
}

export function parseRecipients(value: unknown): string[] {
  return String(value || '').split(/[,;]/).map(item => item.trim()).filter(Boolean);
}

const json = (value: unknown) => JSON.stringify(value);
const slackEscape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Builds the provider-specific request. Pure: no network access, so tests can assert URL, headers and body. */
export function buildNotificationRequest(config: ProviderSettings, event: string, rawMessage: string): NotificationRequest {
  const provider = config.provider;
  if (!isNotificationProvider(provider)) throw new NotificationDeliveryError('unsupported_provider', 'Unsupported notification provider');
  const title = notificationTitle(event);
  const message = String(rawMessage || '').slice(0, MESSAGE_LIMIT[provider]);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const http = (url: string, body: string): HttpNotificationRequest => ({ kind: 'http', url, headers, body, timeoutMs: HTTP_TIMEOUT_MS[provider as Exclude<NotificationProvider, 'email'>] });
  switch (provider) {
    case 'discord':
      return http(String(config.webhookUrl || ''), json({ content: `**${title}**\n${message}`, allowed_mentions: { parse: [] } }));
    case 'slack':
      return http(String(config.webhookUrl || ''), json({ text: `*${title}*\n${slackEscape(message)}` }));
    case 'teams':
      return http(String(config.webhookUrl || ''), json({
        type: 'message',
        attachments: [{
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: title, weight: 'Bolder', wrap: true }, { type: 'TextBlock', text: message, wrap: true }] }
        }]
      }));
    case 'generic':
      // The bearer token is sent only to the Custom webhook provider, never to chat providers.
      if (config.webhookToken) headers.authorization = `Bearer ${config.webhookToken}`;
      return http(String(config.webhookUrl || ''), json({ event, title, message, service: 'vaultback' }));
    case 'telegram':
      return http(`https://api.telegram.org/bot${encodeURIComponent(String(config.botToken || ''))}/sendMessage`, json({ chat_id: config.chatId, text: `${title}\n${message}`, disable_web_page_preview: true }));
    case 'email': {
      const smtp = config.smtp || {};
      const security = (SMTP_SECURITY_MODES as readonly string[]).includes(String(smtp.security)) ? smtp.security as SmtpSecurity : 'starttls';
      const auth = smtp.username ? { user: smtp.username, pass: smtp.password || '' } : undefined;
      return {
        kind: 'email',
        transport: {
          host: smtp.host, port: Number(smtp.port), secure: security === 'tls', requireTLS: security === 'starttls', ignoreTLS: security === 'none', auth,
          connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000, dnsTimeout: 10000,
          tls: { minVersion: 'TLSv1.2' }
        },
        mail: { from: String(smtp.from || ''), to: parseRecipients(smtp.to), subject: `VaultBack: ${title}`, text: message }
      };
    }
  }
}

/** Delivers a built request. HTTP requests never follow redirects and connect only to addresses the guard allows. */
export async function deliverNotificationRequest(request: NotificationRequest): Promise<void> {
  if (request.kind === 'email') return deliverEmail(request);
  return deliverHttp(request);
}

async function deliverEmail(request: EmailNotificationRequest) {
  const transport = nodemailer.createTransport(request.transport as any);
  try { await transport.sendMail(request.mail); }
  catch (error: any) {
    if (error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') throw new NotificationDeliveryError('timeout', 'Notification delivery timed out');
    throw new NotificationDeliveryError(alertErrorCode(error), `Notification delivery failed (${alertErrorCode(error)})`);
  } finally { transport.close?.(); }
}

function deliverHttp(request: HttpNotificationRequest): Promise<void> {
  const url = assertSafeWebhookUrl(request.url);
  const body = Buffer.from(request.body, 'utf8');
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(deadline); if (error) reject(error); else resolve(); };
    const outgoing = https.request({
      method: 'POST', protocol: 'https:', hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 443, path: `${url.pathname}${url.search}`,
      headers: { ...request.headers, 'content-length': String(body.length), 'user-agent': 'VaultBack-Notifier' },
      lookup: guardedNotificationLookup as any, agent: false
    }, response => {
      const status = Number(response.statusCode || 0);
      let received = 0;
      // Drain and discard: provider bodies can echo secrets and are never stored.
      response.on('data', (chunk: Buffer) => { received += chunk.length; if (received > 65536) response.destroy(); });
      response.on('error', () => undefined);
      response.on('end', () => finish(status >= 200 && status < 300 ? undefined : new NotificationDeliveryError(`http_${status}`, `Notification provider returned HTTP ${status}`)));
      response.on('close', () => finish(status >= 200 && status < 300 ? undefined : new NotificationDeliveryError(`http_${status}`, `Notification provider returned HTTP ${status}`)));
    });
    const deadline = setTimeout(() => { outgoing.destroy(); finish(new NotificationDeliveryError('timeout', 'Notification delivery timed out')); }, request.timeoutMs);
    deadline.unref?.();
    outgoing.on('error', (error: any) => finish(error instanceof NotificationDeliveryError ? error : new NotificationDeliveryError(alertErrorCode(error), `Notification delivery failed (${alertErrorCode(error)})`)));
    outgoing.end(body);
  });
}
