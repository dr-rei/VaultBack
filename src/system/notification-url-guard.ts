import dns from 'node:dns';
import net from 'node:net';
import { NotificationDeliveryError } from './notification-errors';

/**
 * Server-side request forgery guard for webhook notification providers (Slack, Teams, Discord, Custom webhook,
 * Telegram). A destination must be HTTPS, carry no credentials in the URL and resolve only to public addresses.
 * The check runs when settings are saved and again on every connection (through `guardedNotificationLookup`),
 * so a host that later resolves to an internal address (DNS rebinding) is refused at send time.
 *
 * NOTIFICATION_ALLOW_PRIVATE_TARGETS=true permits private (RFC 1918, CGNAT, unique-local) and loopback addresses
 * for intranet webhooks. Link-local addresses (including cloud metadata at 169.254.169.254), unspecified,
 * multicast and reserved addresses stay blocked even then.
 */

export type NotificationAddressClass = 'public' | 'private' | 'blocked';
type LookupAddress = { address: string; family: number };

// The seam tests replace to simulate DNS answers. Always returns every address for the host.
export const notificationDns = {
  lookup: (hostname: string): Promise<LookupAddress[]> => dns.promises.lookup(hostname, { all: true, verbatim: true })
};

export function privateNotificationTargetsAllowed() {
  return ['true', '1', 'yes', 'on'].includes(String(process.env.NOTIFICATION_ALLOW_PRIVATE_TARGETS || '').trim().toLowerCase());
}

const privateRanges = new net.BlockList();
for (const [network, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['127.0.0.0', 8]] as const) privateRanges.addSubnet(network, prefix, 'ipv4');
privateRanges.addSubnet('fc00::', 7, 'ipv6');
privateRanges.addAddress('::1', 'ipv6');

const blockedRanges = new net.BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['169.254.0.0', 16], ['192.0.0.0', 24], ['192.0.2.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blockedRanges.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 128], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64]] as const) blockedRanges.addSubnet(network, prefix, 'ipv6');

// IPv6 forms that embed an IPv4 address: IPv4-mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16).
function embeddedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return mapped[1];
  const groups = expandIpv6(lower);
  if (!groups) return null;
  const fromGroups = (high: number, low: number) => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) return fromGroups(groups[6], groups[7]);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(group => group === 0)) return fromGroups(groups[6], groups[7]);
  if (groups[0] === 0x2002) return fromGroups(groups[1], groups[2]);
  return null;
}

function expandIpv6(address: string): number[] | null {
  if (address.includes('.')) return null;
  const [head, tail] = address.split('::');
  const parse = (part?: string) => (part ? part.split(':') : []).map(group => parseInt(group, 16));
  const left = parse(head); const right = address.includes('::') ? parse(tail) : [];
  const groups = address.includes('::') ? [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right] : left;
  return groups.length === 8 && groups.every(group => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

export function classifyNotificationAddress(raw: string): NotificationAddressClass {
  const address = String(raw || '').replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(address);
  if (!family) return 'blocked';
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return classifyNotificationAddress(v4);
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (address === '255.255.255.255' || blockedRanges.check(address, type)) return 'blocked';
  if (privateRanges.check(address, type)) return 'private';
  return 'public';
}

function addressAllowed(address: string) {
  const kind = classifyNotificationAddress(address);
  return kind === 'public' || (kind === 'private' && privateNotificationTargetsAllowed());
}

function blocked() {
  return new NotificationDeliveryError('blocked_address', 'Notification destination resolves to a blocked address');
}

const LOCAL_NAMES = /(^|\.)(localhost|localdomain|internal|local|home\.arpa)$/i;

/** Static checks that need no DNS: scheme, credentials, local names and IP literals. Returns the parsed URL. */
export function assertSafeWebhookUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(String(raw || '').trim()); } catch { throw new NotificationDeliveryError('invalid_url', 'Use a valid HTTPS webhook URL'); }
  if (url.protocol !== 'https:') throw new NotificationDeliveryError('invalid_url', 'Use an HTTPS webhook URL');
  if (url.username || url.password) throw new NotificationDeliveryError('invalid_url', 'Webhook URLs must not contain credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new NotificationDeliveryError('invalid_url', 'Use a valid HTTPS webhook URL');
  if (net.isIP(host)) { if (!addressAllowed(host)) throw blocked(); return url; }
  if (LOCAL_NAMES.test(host.replace(/\.$/, '')) && !privateNotificationTargetsAllowed()) throw blocked();
  return url;
}

/** Full save-time check: static checks plus every address the host resolves to. */
export async function validateWebhookDestination(raw: string): Promise<URL> {
  const url = assertSafeWebhookUrl(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return url;
  await resolveAllowed(host);
  return url;
}

async function resolveAllowed(hostname: string): Promise<LookupAddress[]> {
  let addresses: LookupAddress[];
  try { addresses = await notificationDns.lookup(hostname); } catch { throw new NotificationDeliveryError('dns_failed', 'Notification destination host could not be resolved'); }
  if (!addresses.length) throw new NotificationDeliveryError('dns_failed', 'Notification destination host could not be resolved');
  if (addresses.some(entry => !addressAllowed(entry.address))) throw blocked();
  return addresses;
}

/**
 * `lookup` option for outbound notification connections: resolves every address and refuses the connection
 * if any of them is not allowed, so the address that is checked is the address that is used.
 */
export function guardedNotificationLookup(hostname: string, options: any, callback: (...args: any[]) => void) {
  const all = typeof options === 'object' && options?.all;
  resolveAllowed(hostname).then(addresses => {
    if (all) callback(null, addresses.map(entry => ({ address: entry.address, family: entry.family })));
    else callback(null, addresses[0].address, addresses[0].family);
  }, error => callback(error));
}
