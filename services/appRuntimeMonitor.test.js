const { test, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-monitor-'));
process.env.RUNLABQA_DATA_DIR = root;
process.env.RUNLABQA_RUNTIME_APP_ROOTS = root;

const pm = require('./profileManager');
const { AppRuntimeMonitor } = require('./appRuntimeMonitor');

const originalEnv = { ...process.env };
const monitors = [];
afterEach(() => {
  while (monitors.length) monitors.pop().close();
  process.env = { ...originalEnv, RUNLABQA_DATA_DIR: root, RUNLABQA_RUNTIME_APP_ROOTS: root };
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeProfile(name, config) {
  const profile = pm.createProfile(name);
  const paths = pm.profilePaths(profile.id);
  fs.writeFileSync(paths.config, JSON.stringify({
    projectPath: path.join(root, 'kit'),
    playwrightCmd: 'npx playwright',
    ...config,
  }, null, 2));
  return profile;
}

function fakeIo(events) {
  return {
    to(room) {
      return {
        emit(event, payload) {
          events.push({ room, event, payload });
        },
      };
    },
  };
}

function newMonitor(checkApp, options = {}) {
  const monitor = new AppRuntimeMonitor({
    checkApp: async (app, opts) => checkApp(app, opts),
    intervalMs: 30,
    backoffMs: 30,
    ...options,
  });
  monitors.push(monitor);
  return monitor;
}

function app(id, overrides = {}) {
  return {
    id,
    name: id,
    cwd: root,
    healthUrl: `https://localhost:${id === 'backoffice' ? 5000 : 8990}`,
    startCommand: ['make', 'serve'],
    autoStart: false,
    ...overrides,
  };
}

test('tick comprueba varias apps, emite cambios y no emite eventos redundantes', async () => {
  const profile = makeProfile('multi', {
    runtimeApps: [app('backoffice'), app('api-ng')],
  });
  const events = [];
  const io = fakeIo(events);
  let status = 'down';
  const monitor = newMonitor(async () => ({
    status,
    checkedAt: new Date().toISOString(),
  }));
  monitor.io = io;

  await monitor.tick(profile.id);
  let snapshot = monitor.snapshot(profile.id);
  assert.strictEqual(snapshot.allRunning, false);
  assert.deepStrictEqual(snapshot.apps.map((a) => a.status), ['down', 'down']);
  const afterFirst = events.length;
  assert.strictEqual(afterFirst, 1);

  await delay(40);
  await monitor.tick(profile.id);
  assert.strictEqual(events.length, afterFirst, 'un tick sin cambios no debe emitir');

  status = 'running';
  await delay(120);
  await monitor.tick(profile.id);
  snapshot = monitor.snapshot(profile.id);
  assert.strictEqual(snapshot.allRunning, true);
  assert.strictEqual(snapshot.apps[0].checkedAt !== undefined, true);
  assert.strictEqual(events.length, afterFirst + 1);
  assert.strictEqual(events[events.length - 1].room, `profile:${profile.id}`);
  assert.strictEqual(events[events.length - 1].event, 'runtime:apps-status');
});

test('check manual no espera al tick y devuelve snapshot equivalente a GET', async () => {
  const profile = makeProfile('manual', { runtimeApps: [app('backoffice')] });
  const monitor = newMonitor(async () => ({ status: 'running', checkedAt: new Date().toISOString() }));
  const snapshot = await monitor.check(profile.id);
  assert.strictEqual(snapshot.profileId, profile.id);
  assert.strictEqual(snapshot.apps[0].status, 'running');
  assert.deepStrictEqual(snapshot, monitor.snapshot(profile.id));
  const one = await monitor.check(profile.id, 'backoffice');
  assert.strictEqual(one.apps.length, 1);
});

test('check lento no solapa ni impide verificar otras apps', async () => {
  const profile = makeProfile('slow', { runtimeApps: [app('backoffice'), app('api-ng')] });
  let calls = 0;
  const monitor = newMonitor(async (appConfig) => {
    calls += 1;
    if (appConfig.id === 'backoffice') {
      await delay(30);
      return { status: 'running', checkedAt: new Date().toISOString() };
    }
    return { status: 'down', checkedAt: new Date().toISOString() };
  });
  await monitor.tick(profile.id);
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(
    monitor.snapshot(profile.id).apps.map((a) => a.status),
    ['running', 'down']
  );
});

test('perfil remoto marca unknown, no comprueba localmente y bloquea start', async () => {
  const profile = makeProfile('remote', {
    workstationId: 'otra-workstation',
    runtimeApps: [app('backoffice')],
  });
  let calls = 0;
  const monitor = newMonitor(async () => {
    calls += 1;
    return { status: 'running', checkedAt: new Date().toISOString() };
  });
  await monitor.tick(profile.id);
  assert.strictEqual(calls, 0);
  assert.strictEqual(monitor.snapshot(profile.id).apps[0].status, 'unknown');
  const result = await monitor.startApp(profile.id, 'backoffice');
  assert.strictEqual(result.reason, 'remote-workstation');
});

test('snapshots de perfiles distintos no se mezclan', async () => {
  const first = makeProfile('perfil-a', { runtimeApps: [app('backoffice')] });
  const second = makeProfile('perfil-b', { runtimeApps: [app('api-ng')] });
  const events = [];
  const monitor = newMonitor(async () => ({ status: 'down', checkedAt: new Date().toISOString() }));
  monitor.io = fakeIo(events);
  await monitor.tick(first.id);
  await monitor.tick(second.id);
  assert.strictEqual(monitor.snapshot(first.id).apps[0].id, 'backoffice');
  assert.strictEqual(monitor.snapshot(second.id).apps[0].id, 'api-ng');
  assert.deepStrictEqual(events.map((e) => e.room), [`profile:${first.id}`, `profile:${second.id}`]);
});

test('start(io) crea el worker y close limpia el intervalo', async () => {
  const profile = makeProfile('worker', { runtimeApps: [app('backoffice')] });
  const events = [];
  const monitor = newMonitor(async () => ({ status: 'down', checkedAt: new Date().toISOString() }));
  monitor.start(fakeIo(events));
  assert.ok(monitor.timer);
  await delay(80);
  monitor.close();
  assert.strictEqual(monitor.timer, null);
  const count = events.length;
  await delay(80);
  assert.strictEqual(events.length, count);
  assert.ok(profile.id);
});

test('auto-start activado pasa por starting y dos start concurrentes crean un proceso', async () => {
  const profile = makeProfile('autostart', {
    runtimeApps: [app('backoffice', { autoStart: true })],
  });
  const monitor = newMonitor(async () => ({ status: 'running', checkedAt: new Date().toISOString() }));
  const [first, second] = await Promise.all([
    monitor.startApp(profile.id, 'backoffice', { autoStart: true }),
    monitor.startApp(profile.id, 'backoffice', { autoStart: true }),
  ]);
  assert.strictEqual(first.ok || second.ok, true);
  assert.strictEqual(
    [first.reason, second.reason].includes('start-in-progress'),
    true
  );
  assert.strictEqual(monitor.snapshot(profile.id).apps[0].status, 'running');
  await monitor.stopApp(profile.id, 'backoffice');
});

test('NODE_ENV=production bloquea auto-start sin permiso explícito', async () => {
  const profile = makeProfile('produccion', {
    runtimeApps: [app('backoffice', { autoStart: true })],
  });
  process.env.NODE_ENV = 'production';
  const monitor = newMonitor(async () => ({ status: 'down', checkedAt: new Date().toISOString() }));
  const result = await monitor.startApp(profile.id, 'backoffice', { autoStart: true });
  assert.strictEqual(result.status, 403);
  assert.strictEqual(result.reason, 'auto-start-disabled-in-production');
});
