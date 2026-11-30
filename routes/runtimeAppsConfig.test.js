const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const configRouter = require('./config');

const originalEnv = { ...process.env };
afterEach(() => {
  process.env = { ...originalEnv };
});

function handler(method, routePath = '/') {
  const layer = configRouter.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method]
  );
  assert.ok(layer, `falta ruta ${method} ${routePath}`);
  return layer.route.stack[0].handle;
}

function call(routePath, method, req) {
  return new Promise((resolve, reject) => {
    const res = {
      json(payload) { resolve({ status: this.statusCode || 200, payload }); },
      status(code) { this.statusCode = code; return this; },
    };
    try {
      const result = handler(method, routePath)(req, res);
      if (result && typeof result.then === 'function') result.then(resolve, reject);
    } catch (e) {
      reject(e);
    }
  });
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-runtime-route-'));
  process.env.RUNLABQA_RUNTIME_APP_ROOTS = root;
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectPath: path.join(root, 'kit'),
    playwrightCmd: 'npx playwright',
  }));
  return {
    root,
    profile: { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') },
  };
}

test('POST /api/config no rompe perfiles antiguos y aplica defaults seguros', async () => {
  const { profile } = setup();
  const { status, payload } = await call('/', 'post', {
    body: { projectPath: path.join(path.dirname(profile.config), 'kit') },
    profile,
  });
  assert.strictEqual(status, 200);
  assert.deepStrictEqual(payload.config.runtimeApps, []);
  assert.strictEqual(payload.config.waitForApps, false);
  assert.strictEqual(payload.config.requireApps, false);
  const saved = JSON.parse(fs.readFileSync(profile.config, 'utf-8'));
  assert.deepStrictEqual(saved.runtimeApps, []);
});

test('POST /api/config conserva runtimeApps y no expone secretos en el ida y vuelta', async () => {
  process.env.RUNLABQA_TEST_TOKEN = 'token-super-secreto';
  const { root, profile } = setup();
  const app = {
    id: 'agrimpex-backoffice',
    name: 'Agrimpex Backoffice',
    cwd: root,
    healthUrl: 'https://localhost:5000',
    startCommand: ['make', 'serve'],
    autoStart: false,
    env: { TOKEN: 'no-debe-salir' },
    token: 'no-debe-salir',
  };
  const saved = await call('/', 'post', {
    body: { projectPath: path.join(root, 'kit'), runtimeApps: [app], waitForApps: true, requireApps: true },
    profile,
  });
  assert.strictEqual(saved.status, 200);
  assert.strictEqual(saved.payload.config.runtimeApps[0].id, 'agrimpex-backoffice');
  assert.strictEqual(saved.payload.config.runtimeApps[0].autoStart, false);
  assert.strictEqual(saved.payload.config.waitForApps, true);
  assert.strictEqual(saved.payload.config.requireApps, true);
  assert.ok(!('env' in saved.payload.config.runtimeApps[0]));
  assert.ok(!('token' in saved.payload.config.runtimeApps[0]));

  const loaded = await call('/', 'get', { profile });
  assert.strictEqual(loaded.payload.runtimeApps[0].healthUrl, 'https://localhost:5000');
  assert.ok(!JSON.stringify(loaded.payload).includes('no-debe-salir'));
  assert.ok(!JSON.stringify(loaded.payload).includes('token-super-secreto'));

  const again = await call('/', 'post', {
    body: { projectPath: path.join(root, 'kit') },
    profile,
  });
  assert.strictEqual(again.payload.config.runtimeApps.length, 1);
  assert.strictEqual(again.payload.config.waitForApps, true);
  assert.strictEqual(again.payload.config.requireApps, true);
});

test('POST /api/config rechaza startCommand con shell injection', async () => {
  const { root, profile } = setup();
  const res = await call('/', 'post', {
    body: {
      projectPath: path.join(root, 'kit'),
      runtimeApps: [{
        id: 'mala', cwd: root, healthUrl: ' https://localhost:5000 ',
        startCommand: ['make', 'serve && rm -rf /'],
      }],
    },
    profile,
  });
  assert.strictEqual(res.status, 400);
  assert.match(res.payload.error, /shell/);
});
