const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const http = require('http');
const router = require('./runtimeApps');
const { monitor } = require('../services/appRuntimeMonitor');

const original = {
  snapshot: monitor.snapshot,
  check: monitor.check,
  startApp: monitor.startApp,
  stopApp: monitor.stopApp,
  startAll: monitor.startAll,
  stopAll: monitor.stopAll,
};
afterEach(() => Object.assign(monitor, original));

function snapshot(profileId = 'perfil-1') {
  return {
    profileId,
    checkedAt: new Date().toISOString(),
    allRunning: false,
    allConfigured: true,
    apps: [{ id: 'backoffice', status: 'down', managed: false }],
  };
}

async function request(method, urlPath) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.profile = { id: 'perfil-1' }; next(); });
  app.use('/api/runtime/apps', router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, method, path: urlPath, headers: { 'content-type': 'application/json' },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null }));
      });
      req.on('error', reject);
      req.end();
    });
    return response;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /status devuelve snapshot sin efectos secundarios', async () => {
  let checks = 0;
  monitor.snapshot = async () => { throw new Error('no debe llamarse'); };
  monitor.check = async () => { checks += 1; return snapshot(); };
  monitor.snapshot = () => snapshot();
  const res = await request('GET', '/api/runtime/apps/status');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.profileId, 'perfil-1');
  assert.strictEqual(checks, 0);
});

test('POST /check y /check/:id devuelven snapshot; id desconocido es 404', async () => {
  const seen = [];
  monitor.check = async (profileId, appId) => {
    seen.push([profileId, appId]);
    return appId === 'no-existe' ? null : snapshot(profileId);
  };
  const all = await request('POST', '/api/runtime/apps/check');
  assert.strictEqual(all.status, 200);
  assert.deepStrictEqual(seen[0], ['perfil-1', undefined]);

  const one = await request('POST', '/api/runtime/apps/check/backoffice');
  assert.strictEqual(one.status, 200);
  assert.deepStrictEqual(seen[1], ['perfil-1', 'backoffice']);

  const missing = await request('POST', '/api/runtime/apps/check/no-existe');
  assert.strictEqual(missing.status, 404);
});

test('start/stop: 404 desconocido, 409 conflicto externo, 200 gestionado', async () => {
  monitor.startApp = async (_profileId, id) => {
    if (id === 'no-existe') return { ok: false, status: 404, reason: 'app-not-found' };
    if (id === 'externa') return { ok: false, status: 409, reason: 'already-running' };
    return { ok: true, snapshot: snapshot() };
  };
  monitor.stopApp = async (_profileId, id) => {
    if (id === 'no-existe') return { ok: false, status: 404, reason: 'app-not-found' };
    if (id === 'externa') return { ok: false, status: 409, reason: 'not-managed' };
    return { ok: true, snapshot: snapshot() };
  };
  assert.strictEqual((await request('POST', '/api/runtime/apps/no-existe/start')).status, 404);
  assert.strictEqual((await request('POST', '/api/runtime/apps/externa/start')).status, 409);
  assert.strictEqual((await request('POST', '/api/runtime/apps/backoffice/start')).status, 200);
  assert.strictEqual((await request('POST', '/api/runtime/apps/externa/stop')).status, 409);
  assert.strictEqual((await request('POST', '/api/runtime/apps/backoffice/stop')).status, 200);
});

test('start-all/stop-all devuelven resultados por id y resumen parcial', async () => {
  monitor.startAll = async () => ({
    ok: false,
    results: { a: { ok: true }, b: { ok: false, reason: 'start-timeout' } },
    snapshot: snapshot(),
  });
  monitor.stopAll = async () => ({ ok: true, results: { a: { ok: true } } });
  const started = await request('POST', '/api/runtime/apps/start-all');
  assert.strictEqual(started.status, 500);
  assert.deepStrictEqual(started.body.results, {
    a: { ok: true }, b: { ok: false, reason: 'start-timeout' },
  });
  const stopped = await request('POST', '/api/runtime/apps/stop-all');
  assert.strictEqual(stopped.status, 200);
  assert.deepStrictEqual(stopped.body.results, { a: { ok: true } });
});

test('id inválido devuelve 400 antes de ejecutar acciones', async () => {
  monitor.startApp = async () => { throw new Error('no debe ejecutarse'); };
  const res = await request('POST', '/api/runtime/apps/%20mal%20/start');
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error, 'invalid-app-id');
});

test('las acciones reciben el profileId del request', async () => {
  const ids = [];
  monitor.startApp = async (profileId) => { ids.push(profileId); return { ok: true }; };
  await request('POST', '/api/runtime/apps/backoffice/start');
  assert.deepStrictEqual(ids, ['perfil-1']);
});
