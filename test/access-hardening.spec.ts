import { trustProxySetting } from '../src/common/app-config';
import { rateLimitBucket } from '../src/common/rate-limit-policy';

describe('rate-limit bucket selection', () => {
  const noSession = () => false;
  const withSession = () => true;

  it('limits login and setup in every environment', () => {
    for (const production of [true, false]) {
      expect(rateLimitBucket('/api/auth/login', noSession, production)).toBe('auth');
      expect(rateLimitBucket('/api/auth/setup', noSession, production)).toBe('auth');
    }
  });

  it('gives unauthenticated event-stream attempts their own bucket and leaves authenticated streams to per-session limits', () => {
    expect(rateLimitBucket('/api/events', noSession, false)).toBe('events');
    expect(rateLimitBucket('/api/events', noSession, true)).toBe('events');
    expect(rateLimitBucket('/api/events', withSession, true)).toBeNull();
  });

  it('applies the general API bucket in production only and never limits static files', () => {
    expect(rateLimitBucket('/api/jobs', withSession, true)).toBe('api');
    expect(rateLimitBucket('/api/jobs', withSession, false)).toBeNull();
    expect(rateLimitBucket('/app.js', noSession, true)).toBeNull();
  });
});

describe('TRUST_PROXY parsing', () => {
  it('trusts no proxy unless configured', () => {
    expect(trustProxySetting('')).toBe(false);
    expect(trustProxySetting(undefined)).toBe(false);
    expect(trustProxySetting('false')).toBe(false);
  });

  it('accepts true, a hop count, and a list of addresses or CIDR ranges', () => {
    expect(trustProxySetting('true')).toBe(true);
    expect(trustProxySetting('1')).toBe(1);
    expect(trustProxySetting('127.0.0.1, 10.0.0.0/8, ::1, loopback')).toEqual(['127.0.0.1', '10.0.0.0/8', '::1', 'loopback']);
  });

  it('rejects values that are not addresses so a typo cannot silently trust every client', () => {
    expect(() => trustProxySetting('proxy.example.com')).toThrow(/TRUST_PROXY/);
  });
});
