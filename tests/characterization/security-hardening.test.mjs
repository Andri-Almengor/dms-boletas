import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  actionRateLimitPolicy,
  consumeRateLimit,
  pruneRateLimitBuckets,
  resolveRequestId,
  validateActionEnvelope,
} from '../../backend/src/core/request-security.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const source = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');

const SECURITY_CONFIG = {
  securityLoginRateLimitMax: 2,
  securityLoginRateLimitWindowMs: 60_000,
  securityPublicWriteRateLimitMax: 3,
  securityPublicWriteRateLimitWindowMs: 120_000,
  securityPublicReadRateLimitMax: 4,
  securityPublicReadRateLimitWindowMs: 180_000,
  securityActionRateLimitMax: 5,
  securityActionRateLimitWindowMs: 240_000,
};

test('valida el sobre de acciones sin modificar payloads compatibles', () => {
  const payload = { boletaUid: 'B-1', evidencias: [{ localId: 'E-1' }] };
  const result = validateActionEnvelope({
    route: 'boletas.update',
    payload,
    sessionToken: 'token-seguro',
  });

  assert.equal(result.route, 'boletas.update');
  assert.equal(result.payload, payload);
  assert.equal(result.sessionToken, 'token-seguro');
});

test('rechaza rutas, payloads y claves peligrosas antes del router', () => {
  assert.throws(
    () => validateActionEnvelope({ route: '<script>', payload: {} }),
    (error) => error.code === 'INVALID_ACTION_ROUTE' && error.status === 400,
  );
  assert.throws(
    () => validateActionEnvelope({ route: 'boletas.update', payload: [] }),
    (error) => error.code === 'INVALID_ACTION_PAYLOAD',
  );
  const polluted = JSON.parse('{"constructor":{"prototype":{"admin":true}}}');
  assert.throws(
    () => validateActionEnvelope({ route: 'boletas.update', payload: polluted }),
    (error) => error.code === 'UNSAFE_PAYLOAD_KEY',
  );
});

test('aplica políticas distintas a login, escrituras públicas y acciones privadas', () => {
  assert.deepEqual(actionRateLimitPolicy('auth.login', SECURITY_CONFIG), {
    name: 'login', limit: 2, windowMs: 60_000,
  });
  assert.deepEqual(actionRateLimitPolicy('survey.public.submit', SECURITY_CONFIG), {
    name: 'public-write', limit: 3, windowMs: 120_000,
  });
  assert.deepEqual(actionRateLimitPolicy('ticket.signature.public.get', SECURITY_CONFIG), {
    name: 'public-read', limit: 4, windowMs: 180_000,
  });
  assert.deepEqual(actionRateLimitPolicy('boletas.list', SECURITY_CONFIG), {
    name: 'action', limit: 5, windowMs: 240_000,
  });
});

test('el limitador conserva ventana, retry-after y limpieza acotada', () => {
  const buckets = new Map();
  const policy = { limit: 2, windowMs: 10_000 };
  assert.equal(consumeRateLimit(buckets, 'login|ip', policy, 1_000).allowed, true);
  assert.equal(consumeRateLimit(buckets, 'login|ip', policy, 1_001).allowed, true);
  const blocked = consumeRateLimit(buckets, 'login|ip', policy, 1_002);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSeconds, 10);

  assert.equal(consumeRateLimit(buckets, 'login|ip', policy, 11_001).allowed, true);
  buckets.set('expired', { count: 1, resetAt: 1, lastSeen: 1 });
  pruneRateLimitBuckets(buckets, { now: 20_000, maxBuckets: 100 });
  assert.equal(buckets.has('expired'), false);
});

test('acepta request IDs seguros y reemplaza valores manipulados', () => {
  assert.equal(resolveRequestId('req-12345678'), 'req-12345678');
  assert.match(resolveRequestId('<script>'), /^[0-9a-f-]{36}$/i);
});

test('la aplicación activa CSP, validación, rate limit y errores sin filtrar detalles internos', () => {
  const app = source('backend/src/app.js');
  const server = source('backend/src/server.js');
  const middleware = source('backend/src/middleware/security.middleware.js');
  const workflow = source('.github/workflows/validate.yml');
  const packageJson = source('package.json');
  const backendPackage = source('backend/package.json');

  assert.match(app, /contentSecurityPolicy/);
  assert.match(app, /objectSrc: \["'none'"\]/);
  assert.match(app, /actionEnvelopeMiddleware, actionRateLimitMiddleware/);
  assert.match(app, /PAYLOAD_TOO_LARGE/);
  assert.match(app, /INVALID_JSON/);
  assert.match(app, /res\.json\(\{ ok: true, data \}\)/);
  assert.doesNotMatch(app, /res\.json\(\{ ok: true, data, requestId/);

  assert.match(middleware, /RateLimit-Limit/);
  assert.match(middleware, /X-Request-ID/);
  assert.match(middleware, /const key = `\$\{policy\.name\}\|\$\{clientAddress\(req\)\}`/);
  assert.doesNotMatch(middleware, /clientAddress\(req\).*route\.toLowerCase/);
  assert.match(server, /env\.healthDetailsPublic/);
  assert.match(server, /requestPath === '\/api\/health'/);
  assert.match(server, /FRONTEND_ORIGIN permite cualquier origen/);
  assert.match(workflow, /permissions:\s*\n\s*contents: read/);
  assert.doesNotMatch(workflow, /git push origin/);
  assert.match(workflow, /Audit production dependencies/);
  assert.match(workflow, /Collect final metrics and validation/);
  assert.equal(JSON.parse(packageJson).dependencies["react-router-dom"], "7.18.7");
  assert.match(packageJson, /"audit:security"/);
  assert.match(packageJson, /"report:final"/);
  assert.match(backendPackage, /"nodemailer": "10\.2\.1"/);
});


test('el backend fija body-parser corregido contra caída por solicitudes comprimidas', () => {
  const lock = JSON.parse(source('backend/package-lock.json'));
  const parser = lock.packages['node_modules/body-parser'];
  const express = lock.packages['node_modules/express'];
  const [major, minor, patch] = parser.version.split('.').map(Number);
  const safe = major === 1 && (minor > 20 || (minor === 20 && patch >= 9))
    || major === 2 && (minor > 4 || (minor === 4 && patch >= 0))
    || major > 2;

  assert.ok(safe, `body-parser ${parser.version} es vulnerable a GHSA-27r3-jxmh-p828`);
  assert.match(parser.resolved, new RegExp(`/body-parser-${parser.version.replaceAll('.', '\\.')}\\.tgz$`));
  assert.match(parser.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(express.dependencies['body-parser'], '~1.20.5');
  assert.equal(major, 1, 'Express 4 debe continuar usando la línea 1.x compatible');
});


test('React Router y unzipper conservan versiones corregidas y lockfiles coherentes', () => {
  const frontend = JSON.parse(source('package.json'));
  const lock = JSON.parse(source('package-lock.json')).packages;
  const backend = JSON.parse(source('backend/package.json'));
  const backendLock = JSON.parse(source('backend/package-lock.json')).packages;

  // GHSA-x8j4-g9rr-8j87: no volver a la línea vulnerable 6.x.
  assert.equal(frontend.dependencies['react-router-dom'], '7.18.7');
  assert.equal(lock[''].dependencies['react-router-dom'], '7.18.7');
  assert.equal(lock['node_modules/react-router-dom'].version, '7.18.7');
  assert.equal(lock['node_modules/react-router-dom'].dependencies['react-router'], '7.18.7');
  assert.equal(lock['node_modules/react-router'].version, '7.18.7');
  assert.equal(lock['node_modules/@remix-run/router'], undefined);
  for (const name of ['react-router', 'react-router-dom']) {
    assert.match(lock['node_modules/' + name].integrity, /^sha512-/);
  }

  // GHSA-2756-j7rr-9464: el override queda limitado al ExcelJS existente.
  assert.equal(backend.devDependencies.exceljs, '4.4.0');
  assert.equal(backend.overrides.exceljs.unzipper, '0.12.5');
  assert.equal(backendLock['node_modules/exceljs'].version, '4.4.0');
  const unzipper = Object.entries(backendLock).filter(([key]) => key.endsWith('/node_modules/unzipper') || key === 'node_modules/unzipper');
  assert.ok(unzipper.length > 0);
  for (const [, pkg] of unzipper) {
    assert.equal(pkg.version, '0.12.5');
    assert.equal(pkg.dev, true);
    assert.match(pkg.integrity, /^sha512-/);
  }
});

test('React Router actualizado reconoce las rutas reales de mantenimiento y conserva filtros al regresar', async () => {
  const { createMemoryRouter } = await import('react-router-dom');
  const app = source('src/app/App.jsx');
  const paths = ['mantenimientos', 'mantenimientos/nuevo', 'mantenimientos/:maintenanceId', 'mantenimientos/:maintenanceId/editar', 'mantenimientos/:maintenanceId/dispositivos/:deviceId'];
  for (const route of paths) assert.ok(app.includes('path="' + route + '"'));
  const list = '/mantenimientos?estado=FINALIZADO&cliente=Beta';
  const router = createMemoryRouter([{ path: '/', children: paths.map((route) => ({ id: route, path: route })) }], { initialEntries: [list] });
  try {
    assert.equal(router.state.matches.at(-1).route.id, 'mantenimientos');
    await router.navigate('/mantenimientos/M-127');
    assert.equal(router.state.matches.at(-1).params.maintenanceId, 'M-127');
    await router.navigate(-1);
    assert.equal(router.state.location.pathname + router.state.location.search, list);
    await router.navigate('/mantenimientos/nuevo');
    assert.equal(router.state.matches.at(-1).route.id, 'mantenimientos/nuevo');
    await router.navigate('/mantenimientos/M-127/dispositivos/D-1');
    assert.equal(router.state.matches.at(-1).params.deviceId, 'D-1');
  } finally {
    router.dispose();
  }
});
