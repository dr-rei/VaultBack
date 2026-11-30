import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AppModule } from './app.module';
import { configuredEnvValue, isProductionEnvironment, rateLimitPerMinute, trustProxySetting } from './common/app-config';
import { AUTH_RATE_LIMIT, EVENTS_RATE_LIMIT, rateLimitBucket } from './common/rate-limit-policy';
import { EnvironmentExceptionFilter } from './common/environment-exception.filter';
import { applyImportBodyLimit } from './common/import-body-limit';
import { helmetContentSecurityPolicy } from './common/content-security-policy';
import { SystemService } from './system/system.service';
import { AuthService } from './auth/auth.service';
import { AssetCacheService, buildVersionedAssetManifest, noStoreHeaders, rewriteVersionedAssetReferences, versionedAssetHeaders } from './system/asset-cache.service';

type ApplicationProtocol = 'http' | 'https' | 'both';

function configuredProtocol(): ApplicationProtocol {
  const value = String(process.env.APP_PROTOCOL || 'http').trim().toLowerCase();
  if (value !== 'http' && value !== 'https' && value !== 'both') throw new Error('APP_PROTOCOL must be http, https, or both.');
  return value;
}

function normalizeHost(value: unknown) {
  let host = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else if (host.split(':').length <= 2) host = host.split(':')[0];
  return host;
}

function allowedDomains() {
  const configured = configuredEnvValue('APP_DOMAIN').split(',').map(normalizeHost).filter(Boolean);
  if (configured.length) return configured;
  if (isProductionEnvironment()) throw new Error('APP_DOMAIN is required when NODE_ENV=production. Set one or more allowed hostnames separated by commas.');
  return ['localhost', '127.0.0.1', '::1'];
}

function tlsOptions(protocol: ApplicationProtocol) {
  if (protocol === 'http') return undefined;
  const certificate = String(process.env.HTTPS_CERT_FILE || '').trim();
  const privateKey = String(process.env.HTTPS_KEY_FILE || '').trim();
  if (!certificate || !privateKey) throw new Error('HTTPS_CERT_FILE and HTTPS_KEY_FILE are required when APP_PROTOCOL is https or both.');
  const certPath = path.resolve(process.cwd(), certificate);
  const keyPath = path.resolve(process.cwd(), privateKey);
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) throw new Error('The configured HTTPS certificate or private-key file does not exist.');
  return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
}

// A hop count trusts that many proxies nearest to VaultBack (the same rule Fastify applies to a number).
function fastifyTrustProxy() {
  const trust = trustProxySetting();
  return typeof trust === 'number' ? (_address: string, hop: number) => hop < trust : trust;
}

async function bootstrap() {
  const protocol = configuredProtocol();
  const domains = allowedDomains();
  const tls = tlsOptions(protocol);
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ logger: true, trustProxy: fastifyTrustProxy(), ...(tls ? { https: tls } : {}) }));
  const isProduction = isProductionEnvironment();
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, disableErrorMessages: isProduction }));
  app.useGlobalFilters(new EnvironmentExceptionFilter(isProduction));
  await app.register(cookie);
  await app.register(helmet, { contentSecurityPolicy: helmetContentSecurityPolicy() });
  const server = app.getHttpAdapter().getInstance();
  const system = app.get(SystemService);
  const auth = app.get(AuthService);
  // Raise the body limit for the full import route only; this must run before Nest registers its routes in listen().
  // Before the large body is read, require the primary administrator's session and CSRF token; the controller repeats every check.
  applyImportBodyLimit(server, undefined, request => {
    const session = auth.getSession(request);
    if (!session) return { statusCode: 401, message: 'Login required' };
    if (session.auth_type === 'api_token') return { statusCode: 403, message: 'This action needs a signed-in browser session; API tokens cannot use it.' };
    if (request.headers?.['x-csrf-token'] !== session.csrf_token) return { statusCode: 401, message: 'CSRF validation failed' };
    if (session.role !== 'admin' || !auth.isPrimaryUser(session.user_id)) return { statusCode: 403, message: 'Only the first administrator can import a full configuration' };
    return null;
  });
  const assetCache = app.get(AssetCacheService);
  server.addHook('onRequest', async (request, reply) => {
    if (!domains.includes(normalizeHost(request.headers?.host))) return reply.code(421).send({ message: 'Host not allowed' });
  });
  server.addHook('onRequest', async (request) => {
    const requestPath = String(request.url || '').split('?')[0];
    if (requestPath.startsWith('/api/') && requestPath !== '/api/events' && !/^\/api\/auth\/(login|setup)$/.test(requestPath)) system.recordApiRequest(request);
  });
  server.addHook('onRequest', async (request, reply) => {
    const requestPath = String(request.url || '').split('?')[0];
    if (requestPath === '/api' || requestPath.startsWith('/api/')) {
      for (const [name, value] of Object.entries(noStoreHeaders())) reply.header(name, value);
    }
  });
  const swaggerEnabled = String(process.env.SWAGGER_ENABLED || '').trim().toLowerCase() === 'true';
  if (swaggerEnabled) {
    server.addHook('onRequest', async (request, reply) => {
      const requestPath = String(request.url || '').split('?')[0];
      if (!requestPath.startsWith('/api/docs')) return;
      for (const [name, value] of Object.entries(noStoreHeaders())) reply.header(name, value);
      reply.header('Vary', 'Cookie');
      const session = auth.getSession(request);
      if (!session || session.role !== 'admin') return reply.code(404).send({ message: 'Not found' });
    });
    const swaggerConfig = new DocumentBuilder().setTitle('VaultBack API').setDescription('Administrator API documentation for VaultBack').setVersion(system.getAppVersion()).addCookieAuth('vb_session').addBearerAuth({ type: 'http', scheme: 'bearer', description: 'API token (vbt_...) created under Settings, Security' }).build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document, {
      jsonDocumentUrl: 'api/docs-json',
      customfavIcon: '/assets/vaultback-logo.png',
      customSiteTitle: 'VaultBack API',
      swaggerOptions: { persistAuthorization: false }
    });
  }
  {
    // Rate-limit API traffic without making normal frontend assets compete for the same bucket.
    // Login and setup use a stricter bucket in every environment because they are the highest-value
    // brute-force target; unauthenticated event-stream attempts have their own bucket. The general API
    // bucket applies in production only. Client addresses follow TRUST_PROXY (see app-config.ts).
    await app.register(rateLimit, { global: false });
    const limiters = {
      api: server.rateLimit({ max: rateLimitPerMinute(), timeWindow: '1 minute', groupId: 'api' }),
      auth: server.rateLimit({ ...AUTH_RATE_LIMIT, groupId: 'auth' }),
      events: server.rateLimit({ ...EVENTS_RATE_LIMIT, groupId: 'events' })
    };
    server.addHook('onRequest', async (request, reply) => {
      const requestPath = String(request.url || '').split('?')[0];
      const bucket = rateLimitBucket(requestPath, () => Boolean(auth.getSession(request)), isProduction);
      if (!bucket) return;
      return limiters[bucket].call(server, request, reply);
    });
  }
  const publicRoot = path.resolve(process.cwd(), 'public');
  const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
  const versionedAssets = buildVersionedAssetManifest(publicRoot);
  const versionedAssetsByPath = new Map(versionedAssets.map(asset => [asset.path, asset]));
  const indexHtml = rewriteVersionedAssetReferences(fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8'), versionedAssets);
  const frontendRoutes = new Set(['/', '/overview', '/databases', '/connections', '/storage', '/schedules', '/jobs', '/history', '/runs', '/recovery', '/guide', '/help', '/settings', '/sessions']);
  app.getHttpAdapter().getInstance().get('/*', async (request: any, reply: any) => {
    const requested = String(request.url || '/').split('?')[0];
    const normalizedPath = requested.replace(/\/+$/, '') || '/';
    const noStore = () => { for (const [name, value] of Object.entries(noStoreHeaders())) reply.header(name, value); };
    if (requested.startsWith('/_assets/')) {
      const asset = versionedAssetsByPath.get(requested);
      if (!asset) {
        noStore();
        return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
      }
      for (const [name, value] of Object.entries(versionedAssetHeaders(assetCache.getConfig()))) reply.header(name, value);
      return reply.type(mime[path.extname(asset.name).toLowerCase()] || 'application/octet-stream').send(asset.content);
    }
    const relative = requested === '/' ? 'index.html' : requested.replace(/^\/+/, '');
    const candidate = path.resolve(publicRoot, relative);
    const safe = candidate === publicRoot || candidate.startsWith(`${publicRoot}${path.sep}`);
    const fileExists = safe && fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    if (fileExists) {
      const extension = path.extname(candidate).toLowerCase();
      noStore();
      const content = path.resolve(candidate) === path.join(publicRoot, 'index.html') ? indexHtml : fs.readFileSync(candidate);
      return reply.type(mime[extension] || 'application/octet-stream').send(content);
    }
    if (normalizedPath === '/api' || normalizedPath.startsWith('/api/')) return reply.code(404).send({ message: 'Not found' });
    noStore();
    if (frontendRoutes.has(normalizedPath)) return reply.type(mime['.html']).send(indexHtml);
    return reply.code(404).type(mime['.html']).send(indexHtml);
  });
  app.enableShutdownHooks();
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3010);
  const httpPort = Number(process.env.HTTP_PORT || port);
  const httpsPort = Number(process.env.HTTPS_PORT || 3443);
  if (protocol === 'both' && httpPort === httpsPort) throw new Error('HTTP_PORT and HTTPS_PORT must be different when APP_PROTOCOL=both.');
  await app.listen({ host, port: protocol === 'both' ? httpsPort : port });
  if (protocol === 'both') {
    const redirectServer = http.createServer((request, response) => {
      if (!domains.includes(normalizeHost(request.headers.host))) { response.writeHead(421, { 'content-type': 'application/json; charset=utf-8' }); response.end(JSON.stringify({ message: 'Host not allowed' })); return; }
      const domain = domains[0];
      const portSuffix = httpsPort === 443 ? '' : `:${httpsPort}`;
      response.writeHead(308, { location: `https://${domain}${portSuffix}${request.url || '/'}` });
      response.end();
    });
    app.getHttpAdapter().getInstance().addHook('onClose', async () => {
      if (!redirectServer.listening) return;
      await new Promise<void>(resolve => redirectServer.close(() => resolve()));
    });
    redirectServer.listen({ host, port: httpPort });
  }
}
bootstrap();
