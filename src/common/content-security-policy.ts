// Content-Security-Policy for every response. Scripts load only from this origin: no inline scripts,
// no inline event handlers (script-src-attr 'none'), no eval. Inline style attributes are still
// allowed ('unsafe-inline' in style-src) because rendered markup sets CSS custom properties and
// widths in style attributes; style injection cannot run script. Images allow data: URIs for
// Swagger UI icons. upgrade-insecure-requests is deliberately left out: plain-HTTP deployments
// (APP_PROTOCOL=http on a LAN address) would otherwise break.
export const CONTENT_SECURITY_POLICY_DIRECTIVES: Record<string, string[]> = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'script-src-attr': ["'none'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:'],
  'font-src': ["'self'"],
  'connect-src': ["'self'"],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'none'"],
  'manifest-src': ["'self'"],
  'worker-src': ["'self'"]
};

export function contentSecurityPolicyHeader(directives = CONTENT_SECURITY_POLICY_DIRECTIVES) {
  return Object.entries(directives).map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

// Options for @fastify/helmet: only the directives above (helmet's defaults are not merged in).
export function helmetContentSecurityPolicy() {
  return { useDefaults: false, directives: CONTENT_SECURITY_POLICY_DIRECTIVES };
}
