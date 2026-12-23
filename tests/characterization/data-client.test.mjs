import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearAliasPreferences,
  preferredAliasFor,
  requestFirstAvailable,
} from '../../src/services/aliasResolver.js';
import {
  isAbortError,
  isMissingRouteError,
  isNetworkError,
} from '../../src/services/requestErrors.js';

function missingRoute(message = 'Ruta no encontrada') {
  const error = new Error(message);
  error.code = 'ROUTE_NOT_FOUND';
  error.status = 404;
  return error;
}

test('los aliases solo avanzan cuando la ruta realmente no existe', async () => {
  clearAliasPreferences();
  const calls = [];
  const result = await requestFirstAvailable(['legacy.list', 'current.list'], async (route) => {
    calls.push(route);
    if (route === 'legacy.list') throw missingRoute();
    return { route };
  });

  assert.deepEqual(result, { route: 'current.list' });
  assert.deepEqual(calls, ['legacy.list', 'current.list']);
  assert.equal(preferredAliasFor(['legacy.list', 'current.list']), 'current.list');
});

test('el alias válido se prueba primero en solicitudes posteriores', async () => {
  const calls = [];
  const result = await requestFirstAvailable(['legacy.list', 'current.list'], async (route) => {
    calls.push(route);
    return { route };
  });

  assert.deepEqual(result, { route: 'current.list' });
  assert.deepEqual(calls, ['current.list']);
});

test('un error de red no se interpreta como alias inexistente', async () => {
  clearAliasPreferences();
  const calls = [];
  const network = new TypeError('Failed to fetch');

  await assert.rejects(
    requestFirstAvailable(['primary.list', 'secondary.list'], async (route) => {
      calls.push(route);
      throw network;
    }),
    (error) => error === network,
  );
  assert.deepEqual(calls, ['primary.list']);
  assert.equal(isNetworkError(network), true);
  assert.equal(isMissingRouteError(network), false);
});

test('AbortController cancela antes de iniciar otro alias', async () => {
  clearAliasPreferences();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;

  await assert.rejects(
    requestFirstAvailable(['one.list', 'two.list'], async () => {
      calls += 1;
      return {};
    }, { signal: controller.signal }),
    (error) => isAbortError(error),
  );
  assert.equal(calls, 0);
});

test('la detección de rutas faltantes conserva códigos y mensajes históricos', () => {
  assert.equal(isMissingRouteError(missingRoute()), true);
  assert.equal(isMissingRouteError(new Error('Unknown action: clients.list')), true);
  assert.equal(isMissingRouteError(new Error('Handler not found')), true);
  assert.equal(isMissingRouteError(new Error('Error al procesar la ruta por permisos')), false);
});

test('ONLINE_REQUIRED no se convierte en escritura offline cuando el modo está desactivado', () => {
  const error = new Error('No se pudo conectar al servidor. El modo sin conexión está desactivado.');
  error.code = 'ONLINE_REQUIRED';
  error.status = 503;
  assert.equal(isNetworkError(error), false);
});

// Exercise the Vite modules and the actual retry/deadline code. No remote I/O.
test('cliente HTTP compartido con cancelación y aislamiento por contexto', async t => {
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  t.after(async () => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    await server.close();
  });
  const { apiRequest, canCacheRead, clearReadCache } = await server.ssrLoadModule('/src/api.js');
  const calls = [];
  const reply = (data, status = 200) => new Response(JSON.stringify({ ok: status === 200, data }), { status });
  const pending = () => {
    globalThis.fetch = (_, { signal }) => new Promise(resolve => calls.push({ signal, resolve }));
  };
  const read = (signal, payload = {}, token = 'fixture', route = 'clients.list') =>
    apiRequest(route, payload, token, { signal });

  await t.test('dos consumidores, alias y orden de claves equivalentes, cancelación parcial', async () => {
    pending();
    const a = new AbortController(), b = new AbortController();
    const first = read(a.signal, { filters: { b: 1, a: 2 } });
    const other = read(b.signal, { filters: { a: 2, b: 1 } }, 'fixture', 'clientes.list');
    assert.equal(calls.length, 1);
    a.abort();
    await assert.rejects(first, isAbortError);
    assert.equal(calls[0].signal.aborted, false);
    calls[0].resolve(reply(1));
    assert.equal(await other, 1);
  });

  await t.test('desmontaje y remontaje inmediato no reutilizan un fetch cancelado', async () => {
    const a = new AbortController();
    const cancelled = read(a.signal);
    a.abort();
    assert.equal(calls[1].signal.aborted, true);
    const next = read();
    await assert.rejects(cancelled, isAbortError);
    const joined = read(new AbortController().signal);
    assert.equal(calls.length, 3);
    calls[1].resolve(reply('old'));
    calls[2].resolve(reply('new'));
    assert.deepEqual(await Promise.all([next, joined, read()]), ['new', 'new', 'new']);
    assert.equal(await read(), 'new');
  });

  await t.test('cambio de permisos cancela el vuelo y descarta la respuesta tardía', async () => {
    const old = read(undefined, { page: 2 });
    clearReadCache();
    calls.at(-1).resolve(reply('old'));
    await assert.rejects(old, isAbortError);
    assert.equal(calls.at(-1).signal.aborted, true);
  });

  let count = 0;
  const online = () => { globalThis.fetch = async () => reply(++count); };
  online();
  await t.test('sesión, filtro y TTL determinan hits y misses', async () => {
    let clock = originalNow();
    Date.now = () => clock;
    try {
      const one = await read();
      clock += 14999;
      assert.equal(await read(), one);
      assert.notEqual(await read(undefined, {}, 'another'), one);
      assert.notEqual(await read(undefined, { page: 3 }), one);
      clock++;
      assert.notEqual(await read(), one);
    } finally { Date.now = originalNow; }
  });

  await t.test('la escritura invalida relaciones y lecturas en curso sin descartar otras familias', async () => {
    const clients = await read();
    const tickets = () => read(undefined, {}, 'fixture', 'boletas.list');
    const before = await tickets();
    await apiRequest('boletas.update', {}, 'fixture');
    assert.equal(await read(), clients);
    assert.notEqual(await tickets(), before);
    pending();
    const old = assert.rejects(read(undefined, { page: 8 }), isAbortError);
    online();
    await apiRequest('clientLocations.update', {}, 'fixture');
    const fresh = await read(undefined, { page: 8 });
    calls.at(-1).resolve(reply('old'));
    await old;
    assert.equal(await read(undefined, { page: 8 }), fresh);
    assert.notEqual(await read(), clients);
  });

  await t.test('un rechazo no devuelve datos stale ni queda cacheado', async () => {
    for (const status of [401, 403]) {
      const old = await read();
      globalThis.fetch = async () => reply(null, status);
      await assert.rejects(read(undefined, { page: status }), { status });
      online();
      assert.notEqual(await read(), old);
    }
  });

  await t.test('acciones, medios, enlaces, sync y secretos no se comparten ni persisten', async () => {
    for (const [route, payload, options] of [
      ['auth.me'], ['sync.delta'], ['ticket.signature.public.get'], ['survey.public.get'],
      ['boletas.media.get'], ['customerCases.clientLink.get'], ['passwordVault.dashboard.get'],
      ['credenciales.dashboard.get'], ['clients.list', { token: 'fixture' }],
      ['clients.list', {}, { cache: 'no-store' }], ['config.get', { operation: 'TEST' }],
      ['app.config.get', { operacion: 'GUARDAR' }], ['assistant.chat'], ['boletas.update'],
    ]) {
      assert.equal(canCacheRead(route, payload, 'fixture', options), false, route);
      const send = () => apiRequest(route, payload, 'fixture', options);
      const [first, second] = await Promise.all([send(), send()]);
      assert.notEqual(first, second, route);
      assert.notEqual(second, await send(), route);
    }
  });

  await t.test('el último bloque confirmado invalida la lista, los intermedios no', async () => {
    const tickets = () => apiRequest('boletas.list', {}, 'fixture');
    const before = await tickets();
    for (const complete of [false, true]) {
      globalThis.fetch = async () => reply({ complete });
      await apiRequest('boletas.evidence.large.chunk', {}, 'fixture');
      online();
      assert.equal((await tickets()) === before, !complete);
    }
  });

  await t.test('IndexedDB conserva lecturas operativas y excluye no-store y enlaces', async () => {
    const { IDBFactory } = await import('fake-indexeddb');
    const previousWindow = globalThis.window;
    clearReadCache();
    globalThis.window = {
      indexedDB: new IDBFactory(),
      localStorage: { getItem: key => key === 'dms_offline_mode_enabled' ? 'true' : null },
      dispatchEvent() {},
    };
    try {
      const { requestAvailable } = await server.ssrLoadModule('/src/services/moduleApi.js');
      const store = await server.ssrLoadModule('/src/services/offlineStore.js');
      globalThis.fetch = async () => reply({ items: [] });
      for (const [route, options, persist] of [
        ['clients.list', {}, true],
        ['agenda.list', { cache: 'no-store' }, false],
        ['ticket.signature.public.get', {}, false],
        ['passwordVault.dashboard.get', {}, false],
        ['maintenance.media.get', {}, false],
      ]) {
        await requestAvailable([route], {}, 'fixture', options);
        const key = store.responseCacheKey([route], {}, 'fixture');
        assert.deepEqual(await store.readCachedResponse(key), persist ? { items: [] } : null);
      }
    } finally {
      globalThis.window = previousWindow;
    }
  });
});
