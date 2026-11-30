/**
 * Alert text leaves the host (chat, email, third-party webhooks). Provider error text can contain request URLs,
 * signed query strings, tokens and credentials, so alerts carry a fixed message plus a code from
 * `alertErrorCode`, and every outgoing message is passed through `redactAlertText` as a second line of defense.
 */

const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.-]{1,47}$/;

/** A short, safe error code (for example ECONNREFUSED, AccessDenied, EAUTH), or UNKNOWN. Never the message. */
export function alertErrorCode(error: unknown): string {
  const value = error as { code?: unknown; Code?: unknown; name?: unknown } | null | undefined;
  for (const candidate of [value?.code, value?.Code, value?.name]) {
    if (typeof candidate !== 'string' || !SAFE_CODE.test(candidate)) continue;
    if (['Error', 'TypeError', 'RangeError', 'SyntaxError'].includes(candidate)) continue;
    return candidate;
  }
  return 'UNKNOWN';
}

/** Removes URLs, bearer and basic credentials, Telegram bot tokens and key=value secrets from alert text. */
export function redactAlertText(text: string): string {
  return String(text || '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[redacted URL]')
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, '[redacted token]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 [redacted]')
    .replace(/\b(password|passwd|pwd|pass|token|secret|signature|api[_-]?key|access[_-]?key|secret[_-]?key|x-amz-signature|sig)=([^\s&;,]+)/gi, '$1=[redacted]');
}
