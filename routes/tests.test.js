const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

process.env.RUNLABQA_DOCKER_TRANSPORT = 'agent';
const testControl = require('../services/testControl');
const { clearCached } = require('../services/playwrightCollector');
const router = require('./tests');

const original = {
  collect: testControl.collect,
  run: testControl.run,
  abort: testControl.abort,
  isRemoteRunning: testControl.isRemoteRunning,
  clearRemoteRuns: testControl.clearRemoteRuns,
};

after(() => {
  testControl.collect = original.collect;
  testControl.run = original.run;
  testControl.abort = original.abort;
  testControl.isRemoteRunning = original.isRemoteRunning;
  testControl.clearRemoteRuns = original.clearRemoteRuns;
  delete process.env.RUNLABQA_DOCKER_TRANSPORT;
});

function server(config, projects = ['chromium', 'firefox']) {
  clearCached('p1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tests-route-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'last-collection.json'),
    JSON.stringify({ files: {}, total: 0, projects })
  );
  const app = express();
  app.use(express.json());
  app.set('io', { to: () => ({ emit: () => {} }) });
  app.use((req, res, next) => {
    req.profile = {
      id: 'p1',
      config: configPath,
      reportsDir: path.join(dir, 'reports'),
      dataDir,
      collection: path.join(dir, 'data', 'last-collection.json'),
      entornos: [],
    };
    next();
  });
  app.use('/api/tests', router);
  const srv = http.createServer(app);
  srv.testDir = dir;
  return srv;
}

function req(srv, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({
      ...srv.address(),
      method,
      path: urlPath,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

test('1.2 /tests/status refleja la corrida remota', async () => {
  testControl.clearRemoteRuns();
  testControl.isRemoteRunning = () => false;
  const srv = server({ projectPath: '/kit', workstationId: 'ws-a' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  assert.deepEqual((await req(srv, 'GET', '/api/tests/status')).body, { running: false });

  testControl.isRemoteRunning = () => true;
  assert.deepEqual((await req(srv, 'GET', '/api/tests/status')).body, { running: true });
  srv.close();
});

test('1.2 /tests/run responde 409 cuando hay corrida remota en curso', async () => {
  testControl.isRemoteRunning = () => true;
  testControl.run = async () => { throw new Error('no debería despacharse'); };
  const srv = server({ projectPath: '/kit', workstationId: 'ws-a' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/run', { testIds: ['a.spec.ts::test'] });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /in progress/);
  srv.close();
});

test('1.1 /tests/run rechaza sin proyecto y lista los disponibles', async () => {
  testControl.isRemoteRunning = () => false;
  let dispatched = 0;
  testControl.run = async () => { dispatched += 1; return { mode: 'local', started: true }; };
  const srv = server({ projectPath: '/kit' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/run', { testIds: ['a.spec.ts::test'] });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Proyecto requerido/);
  assert.match(res.body.error, /chromium/);
  assert.match(res.body.error, /firefox/);
  assert.deepEqual(res.body.projects, ['chromium', 'firefox']);
  assert.equal(dispatched, 0);
  srv.close();
});

test('1.1 /tests/run rechaza un proyecto inexistente sin despachar', async () => {
  testControl.isRemoteRunning = () => false;
  let dispatched = 0;
  testControl.run = async () => { dispatched += 1; return { mode: 'local', started: true }; };
  const srv = server({ projectPath: '/kit' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/run', {
    testIds: ['a.spec.ts::test'],
    project: 'webkit',
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /"webkit"/);
  assert.match(res.body.error, /chromium/);
  assert.equal(dispatched, 0);
  srv.close();
});

test('1.1 /tests/run pide actualizar el catálogo cuando no hay proyectos', async () => {
  testControl.isRemoteRunning = () => false;
  let dispatched = 0;
  testControl.run = async () => { dispatched += 1; return { mode: 'local', started: true }; };
  const srv = server({ projectPath: '/kit' }, []);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/run', {
    testIds: ['a.spec.ts::test'],
    project: 'chromium',
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /catálogo/i);
  assert.equal(dispatched, 0);
  srv.close();
});

test('3.1 /tests/run despacha al agente del workstationId', async () => {
  testControl.isRemoteRunning = () => false;
  const dispatched = [];
  testControl.run = async (io, profile, context) => {
    dispatched.push({ profile, context });
    return { mode: 'agent', started: true, requestId: 'req-9', runId: 'agent_run9', agentId: 'ws-a' };
  };
  const srv = server({ projectPath: '/kit', workstationId: 'ws-a' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/run', {
    testIds: ['a.spec.ts::test'],
    params: { ENV: 'QA' },
    project: 'chromium',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.transport, 'agent');
  assert.equal(res.body.workstationId, 'ws-a');
  assert.equal(dispatched[0].context.projectPath, '/kit');
  assert.equal(dispatched[0].context.envVars.ENV, 'QA');
  assert.equal(dispatched[0].context.options.project, 'chromium');
  srv.close();
});

test('3.1 perfil sin workstationId sigue usando la ruta local', async () => {
  testControl.isRemoteRunning = () => false;
  const dispatched = [];
  testControl.run = async (io, profile, context) => {
    dispatched.push(context);
    return { mode: 'local', started: true };
  };
  const srv = server({ projectPath: '/kit' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/run', { testIds: ['a.spec.ts::test'], project: 'chromium' });
  assert.equal(res.status, 200);
  assert.equal(res.body.transport, 'local');
  assert.equal(dispatched.length, 1);
  srv.close();
});

test('3.1 agente no registrado rechaza collect y run con 503', async () => {
  const offline = Object.assign(new Error('Agente ws-x no conectado'), { code: 'AGENT_OFFLINE', workstationId: 'ws-x' });
  testControl.isRemoteRunning = () => false;
  testControl.collect = async () => { throw offline; };
  testControl.run = async () => { throw offline; };
  const srv = server({ projectPath: '/kit', workstationId: 'ws-x' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const c = await req(srv, 'GET', '/api/tests/collect');
  assert.equal(c.status, 503);
  assert.equal(c.body.workstationId, 'ws-x');
  const r = await req(srv, 'POST', '/api/tests/run', { testIds: ['a.spec.ts::test'], project: 'chromium' });
  assert.equal(r.status, 503);
  srv.close();
});

test('3.1 /tests/abort enruta la corrida remota a testControl', async () => {
  const calls = [];
  testControl.abort = async (profile, context) => {
    calls.push({ profile, context });
    return { remote: true, requestId: 'req-9', agentId: 'ws-a' };
  };
  const srv = server({ projectPath: '/kit', workstationId: 'ws-a' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const res = await req(srv, 'POST', '/api/tests/abort');
  assert.equal(res.status, 200);
  assert.equal(res.body.remote, true);
  assert.equal(calls[0].context.profileId, 'p1');
  srv.close();
});

test('3.1 /collect conserva las descripciones cuando la recolección no las devuelve', async () => {
  testControl.isRemoteRunning = () => false;
  testControl.collect = async () => ({
    files: { 'a.spec.ts': ['a.spec.ts::uno'] },
    total: 1,
    projects: ['chromium'],
    descriptions: { 'a.spec.ts::uno': 'Describe: Uno. Prepara: NA. Verifica: OK.' },
  });
  const srv = server({ projectPath: '/kit' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await req(srv, 'GET', '/api/tests/collect');

  testControl.collect = async () => ({
    files: { 'a.spec.ts': ['a.spec.ts::uno'] },
    total: 1,
    projects: ['chromium'],
    descriptions: {},
  });
  const refreshed = await req(srv, 'GET', '/api/tests/collect');
  assert.deepEqual(refreshed.body.descriptions, {
    'a.spec.ts::uno': 'Describe: Uno. Prepara: NA. Verifica: OK.',
  });
  srv.close();
});

test('descriptions viaja en /collect, /cached y se reemplaza al recollectar', async () => {
  clearCached('p1');
  testControl.isRemoteRunning = () => false;
  testControl.collect = async () => ({
    files: { 'a.spec.ts': ['a.spec.ts::uno'] },
    total: 1,
    projects: ['chromium'],
    descriptions: { 'a.spec.ts::uno': 'Describe: Uno. Prepara: NA. Verifica: OK.' },
  });
  const srv = server({ projectPath: '/kit' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  const collected = await req(srv, 'GET', '/api/tests/collect');
  assert.equal(collected.status, 200);
  assert.equal(collected.body.total, 1);
  assert.deepEqual(collected.body.descriptions, {
    'a.spec.ts::uno': 'Describe: Uno. Prepara: NA. Verifica: OK.',
  });

  const cached = await req(srv, 'GET', '/api/tests/cached');
  assert.deepEqual(cached.body.descriptions, collected.body.descriptions);

  const onDisk = JSON.parse(
    fs.readFileSync(path.join(srv.testDir, 'data', 'last-collection.json'), 'utf-8'),
  );
  assert.deepEqual(onDisk.descriptions, collected.body.descriptions);

  testControl.collect = async () => ({
    files: { 'a.spec.ts': ['a.spec.ts::uno'] },
    total: 1,
    projects: ['chromium'],
    descriptions: { 'a.spec.ts::uno': 'Describe: Nuevo. Prepara: NA. Verifica: OK.' },
  });
  await req(srv, 'GET', '/api/tests/collect');
  const refreshed = await req(srv, 'GET', '/api/tests/cached');
  assert.deepEqual(refreshed.body.descriptions, {
    'a.spec.ts::uno': 'Describe: Nuevo. Prepara: NA. Verifica: OK.',
  });
  srv.close();
});
