const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const configRouter = require('./config');

function routeHandler(method, routePath = '/') {
  const layer = configRouter.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method],
  );
  assert.ok(layer, `falta ruta ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack[0].handle;
}

function call(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      json(payload) { resolve(payload); },
      status(code) {
        this.statusCode = code;
        return this;
      },
    };
    try {
      const result = handler(req, res);
      if (result && typeof result.then === 'function') result.then(resolve, reject);
    } catch (e) {
      reject(e);
    }
  });
}

test('POST /config normaliza y persiste formato, calidad y escala de evidencia', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-'));
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectPath: '/proyecto',
    evidence: { screenshot: 'always', imageFormat: 'png', imageQuality: 90, scale: 'css' },
  }));
  const req = {
    body: {
      projectPath: '/proyecto',
      evidence: {
        screenshot: 'always',
        imageFormat: 'JPG',
        imageQuality: '72',
        scale: 'DEVICE',
      },
    },
    profile: { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') },
  };

  const saved = await call(routeHandler('post'), req);
  assert.deepStrictEqual(saved.config.evidence, {
    screenshot: 'always',
    imageFormat: 'jpg',
    imageQuality: 72,
    scale: 'device',
  });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf-8')).evidence, saved.config.evidence);

  // Simula la recarga del perfil: GET /config devuelve lo persistido.
  const reloaded = await call(routeHandler('get'), { profile: req.profile });
  assert.strictEqual(reloaded.evidence.imageFormat, 'jpg');
  assert.strictEqual(reloaded.evidence.imageQuality, 72);
  assert.strictEqual(reloaded.evidence.scale, 'device');
});

test('POST /config conserva valores previos cuando llegan opciones inválidas', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-invalid-'));
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectPath: '/proyecto',
    evidence: { imageFormat: 'jpeg', imageQuality: 80, scale: 'css' },
  }));
  const req = {
    body: {
      projectPath: '/proyecto',
      evidence: { imageFormat: 'webp', imageQuality: 900, scale: ' retina ' },
    },
    profile: { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') },
  };

  const saved = await call(routeHandler('post'), req);
  assert.deepStrictEqual(saved.config.evidence, {
    imageFormat: 'jpeg',
    imageQuality: 80,
    scale: 'css',
  });
});

test('POST /config guarda docsPath, testReportEnabled y testReportPath sin perder campos', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-md-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectPath: project,
    envPath: '/proyecto/.env',
    playwrightCmd: 'npx playwright',
    pytestCmd: 'pytest',
    txtFolderPath: '/txt',
    jsonDataPath: '/json',
    seleniumRemoteUrl: 'http://grid',
    errorImagesPath: '/errors',
    workstationId: 'ws-1',
    evidence: { screenshot: 'always' },
    runtimeApps: [{ id: 'app', cwd: project }],
    unknown: { keep: true },
  }));
  const req = {
    body: {
      docsPath: 'documentacion',
      testReportEnabled: true,
      testReportPath: 'reports/**/*.md',
    },
    profile: { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') },
  };

  const saved = await call(routeHandler('post'), req);
  assert.strictEqual(saved.config.docsPath, 'documentacion');
  assert.strictEqual(saved.config.testReportEnabled, true);
  assert.strictEqual(saved.config.testReportPath, 'reports/**/*.md');
  assert.strictEqual(saved.config.projectPath, project);
  assert.strictEqual(saved.config.envPath, '/proyecto/.env');
  assert.strictEqual(saved.config.txtFolderPath, '/txt');
  assert.strictEqual(saved.config.jsonDataPath, '/json');
  assert.strictEqual(saved.config.seleniumRemoteUrl, 'http://grid');
  assert.strictEqual(saved.config.errorImagesPath, '/errors');
  assert.strictEqual(saved.config.workstationId, 'ws-1');
  assert.strictEqual(saved.config.unknown.keep, true);

  const persisted = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  assert.strictEqual(persisted.docsPath, 'documentacion');
  assert.strictEqual(persisted.testReportEnabled, true);
  assert.strictEqual(persisted.testReportPath, 'reports/**/*.md');
  assert.deepStrictEqual(persisted.unknown, { keep: true });
});

test('POST /config mantiene docsPath y testReport previos si no se envían', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-md-keep-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectPath: project,
    docsPath: 'docs',
    testReportEnabled: true,
    testReportPath: 'reports/resultado.md',
    unknown: 'x',
  }));
  const req = {
    body: { projectPath: project },
    profile: { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') },
  };

  const saved = await call(routeHandler('post'), req);
  assert.strictEqual(saved.config.docsPath, 'docs');
  assert.strictEqual(saved.config.testReportEnabled, true);
  assert.strictEqual(saved.config.testReportPath, 'reports/resultado.md');
  assert.strictEqual(saved.config.unknown, 'x');
});

test('POST /config acepta docsPath vacío y rutas absolutas contenidas', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-md-paths-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projectPath: project }));
  const profile = { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') };

  const empty = await call(routeHandler('post'), {
    body: { docsPath: '', testReportPath: '' },
    profile,
  });
  assert.strictEqual(empty.config.docsPath, '');
  assert.strictEqual(empty.config.testReportPath, '');

  const absolute = await call(routeHandler('post'), {
    body: { docsPath: path.join(project, 'documentacion'), testReportPath: path.join(project, 'reports', 'r.md') },
    profile,
  });
  assert.strictEqual(absolute.config.docsPath, path.join(project, 'documentacion'));
  assert.strictEqual(absolute.config.testReportPath, path.join(project, 'reports', 'r.md'));
});

test('POST /config rechaza docsPath/testReportPath fuera del proyecto y valores inválidos', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-md-reject-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projectPath: project }));
  const profile = { config: configPath, reportsDir: path.join(root, 'reports'), collection: path.join(root, 'collection') };

  const outside = await call(routeHandler('post'), {
    body: { docsPath: path.join(root, 'outside') },
    profile,
  });
  assert.strictEqual(outside.error, 'docsPath debe estar dentro de la carpeta del proyecto');

  const traversal = await call(routeHandler('post'), {
    body: { docsPath: '../docs' },
    profile,
  });
  assert.match(traversal.error, /ruta no permitida/);

  const nul = await call(routeHandler('post'), {
    body: { docsPath: 'docs\0x' },
    profile,
  });
  assert.match(nul.error, /ruta no permitida/);

  const badEnabled = await call(routeHandler('post'), {
    body: { testReportEnabled: 'si' },
    profile,
  });
  assert.strictEqual(badEnabled.error, 'testReportEnabled debe ser booleano');

  const badPath = await call(routeHandler('post'), {
    body: { testReportPath: 'reports/../../x.md' },
    profile,
  });
  assert.match(badPath.error, /ruta no permitida/);
});

test('GET /config completa notifications con defaults', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-notif-default-'));
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projectPath: '/proyecto' }));

  const loaded = await call(routeHandler('get'), { profile: { config: configPath } });
  assert.deepStrictEqual(loaded.notifications, {
    enabled: false,
    docs: true,
    testFailures: true,
  });
});

test('POST /config persiste notifications y conserva valores en guardado parcial', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-notif-'));
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectPath: '/proyecto',
    notifications: { enabled: false, docs: true, testFailures: true },
  }));
  const profile = {
    config: configPath,
    reportsDir: path.join(root, 'reports'),
    collection: path.join(root, 'collection'),
  };

  const enabled = await call(routeHandler('post'), {
    body: { notifications: { enabled: true } },
    profile,
  });
  assert.deepStrictEqual(enabled.config.notifications, {
    enabled: true,
    docs: true,
    testFailures: true,
  });
  assert.deepStrictEqual(
    JSON.parse(fs.readFileSync(configPath, 'utf-8')).notifications,
    enabled.config.notifications
  );

  const partial = await call(routeHandler('post'), {
    body: { notifications: { docs: false } },
    profile,
  });
  assert.deepStrictEqual(partial.config.notifications, {
    enabled: true,
    docs: false,
    testFailures: true,
  });

  // Un guardado sin `notifications` no altera el bloque existente.
  const untouched = await call(routeHandler('post'), {
    body: { projectPath: '/proyecto' },
    profile,
  });
  assert.deepStrictEqual(untouched.config.notifications, {
    enabled: true,
    docs: false,
    testFailures: true,
  });
});

test('POST /config rechaza notifications con tipos inválidos', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-config-notif-invalid-'));
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projectPath: '/proyecto' }));
  const profile = {
    config: configPath,
    reportsDir: path.join(root, 'reports'),
    collection: path.join(root, 'collection'),
  };

  const notObject = await call(routeHandler('post'), {
    body: { notifications: 'si' },
    profile,
  });
  assert.strictEqual(notObject.field, 'notifications');
  assert.strictEqual(notObject.error, 'notifications debe ser un objeto');

  const badField = await call(routeHandler('post'), {
    body: { notifications: { docs: 'si' } },
    profile,
  });
  assert.strictEqual(badField.field, 'notifications.docs');
  assert.strictEqual(badField.error, 'notifications.docs debe ser booleano');

  // Nada se persistió.
  assert.strictEqual(
    JSON.parse(fs.readFileSync(configPath, 'utf-8')).notifications,
    undefined
  );
});
