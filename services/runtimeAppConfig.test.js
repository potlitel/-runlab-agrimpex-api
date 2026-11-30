const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  configDefaults,
  normalizeHealthUrl,
  normalizeRuntimeApps,
  normalizeRuntimeOptions,
  normalizeCommand,
  isProductionAutoStartAllowed,
  redactSecrets,
} = require('./runtimeAppConfig');

const originalEnv = { ...process.env };
afterEach(() => {
  process.env = { ...originalEnv };
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-runtime-config-'));
}

function appRaw(cwd, overrides = {}) {
  return {
    id: 'agrimpex-backoffice',
    name: 'Agrimpex Backoffice',
    cwd,
    healthUrl: 'https://localhost:5000',
    startCommand: ['make', 'serve'],
    autoStart: false,
    ...overrides,
  };
}

test('defaults seguros: sin apps, autoStart/waitForApps/requireApps desactivados', () => {
  assert.deepStrictEqual(configDefaults(), {
    runtimeApps: [],
    waitForApps: false,
    requireApps: false,
  });
  assert.deepStrictEqual(normalizeRuntimeApps(undefined), { apps: [], errors: [] });
  assert.deepStrictEqual(normalizeRuntimeOptions({}), {
    waitForApps: false,
    requireApps: false,
  });
});

test('healthUrl conserva esquema, host y puerto y rechaza URLs no HTTP(S)', () => {
  assert.deepStrictEqual(normalizeHealthUrl('https://localhost:5000'), {
    value: 'https://localhost:5000',
    scheme: 'https',
    host: 'localhost',
    port: '5000',
  });
  assert.deepStrictEqual(normalizeHealthUrl(' http://127.0.0.1:8990/health '), {
    value: 'http://127.0.0.1:8990/health',
    scheme: 'http',
    host: '127.0.0.1',
    port: '8990',
  });
  assert.ok(normalizeHealthUrl('ftp://localhost:5000').error);
  assert.ok(normalizeHealthUrl('localhost:5000').error);
  assert.ok(normalizeHealthUrl('https://user:pass@localhost:5000').error);
});

test('normaliza apps explícitas sin inferir nada desde projectPath', () => {
  const root = tempDir();
  process.env.RUNLABQA_RUNTIME_APP_ROOTS = root;
  const raw = [
    appRaw(root),
    {
      ...appRaw(root, {
        id: 'agrimpex-api-ng',
        healthUrl: 'https://127.0.0.1:8990',
        startCommand: ['php', 'bin/console', 'server:run', '127.0.0.1:8990'],
        autoStart: true,
        healthExpected: '2xx',
        startTimeoutMs: 120000,
        stopCommand: ['php', 'bin/console', 'server:stop'],
      }),
    },
  ];
  const { apps, errors } = normalizeRuntimeApps(raw, { projectPath: path.join(root, 'kit') });
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(apps.length, 2);
  assert.strictEqual(apps[0].healthUrl, 'https://localhost:5000');
  assert.strictEqual(apps[0].autoStart, false);
  assert.strictEqual(apps[1].healthUrl, 'https://127.0.0.1:8990');
  assert.strictEqual(apps[1].autoStart, true);
  assert.strictEqual(apps[1].healthExpected, '2xx');
  assert.strictEqual(apps[1].startTimeoutMs, 120000);
  assert.deepStrictEqual(apps[1].stopCommand, ['php', 'bin/console', 'server:stop']);
});

test('rechaza shell injection, traversal y comandos no permitidos', () => {
  const root = tempDir();
  process.env.RUNLABQA_RUNTIME_APP_ROOTS = root;
  for (const arg of ['serve; rm -rf /', 'serve && whoami', 'serve | cat', '$(id)', '`id`', '../fuera']) {
    assert.ok(normalizeCommand(['make', arg]).error, `debió rechazar ${arg}`);
  }
  assert.ok(normalizeCommand(['bash', '-c', 'id']).error);
  assert.ok(normalizeCommand(['make', 'TOKEN=abc']).error);
  const { apps, errors } = normalizeRuntimeApps([appRaw(root, { cwd: path.join(root, '..') })]);
  assert.strictEqual(apps.length, 0);
  assert.match(errors[0].error, /traversal|rutas permitidas/);
});

test('producción bloquea auto-start salvo permiso explícito', () => {
  delete process.env.NODE_ENV;
  assert.strictEqual(isProductionAutoStartAllowed(), true);
  process.env.NODE_ENV = 'production';
  assert.strictEqual(isProductionAutoStartAllowed(), false);
  process.env.RUNLABQA_RUNTIME_ALLOW_PRODUCTION_AUTO_START = 'true';
  assert.strictEqual(isProductionAutoStartAllowed(), true);
});

test('redactSecrets no devuelve secretos ni asignaciones sensibles', () => {
  process.env.RUNLABQA_TEST_TOKEN = 'super-secreto-123';
  const text = 'falló con super-secreto-123 y API_KEY=abc123 al iniciar';
  const redacted = redactSecrets(text);
  assert.ok(!redacted.includes('super-secreto-123'));
  assert.ok(!redacted.includes('abc123'));
  assert.match(redacted, /\*\*\*/);
});
