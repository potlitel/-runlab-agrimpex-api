const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// El data dir debe existir antes de cargar profileManager (lo captura al require).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-watch-data-'));
process.env.RUNLABQA_DATA_DIR = dataDir;

const pm = require('./profileManager');
const watcher = require('./docsWatcher');
const notifications = require('./notificationManager');

function makeProject({ docs = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-watch-project-'));
  if (docs) fs.mkdirSync(path.join(root, 'docs'));
  return root;
}

function writeConfig(id, patch) {
  const paths = pm.resolveProfile(id);
  const current = JSON.parse(fs.readFileSync(paths.config, 'utf-8'));
  fs.writeFileSync(paths.config, JSON.stringify({ ...current, ...patch }, null, 2));
  return paths;
}

function makeProfile(name, { projectPath, notifications: config } = {}) {
  const entry = pm.createProfile(name);
  writeConfig(entry.id, {
    projectPath: projectPath || '',
    docsPath: '',
    notifications: config,
  });
  return { ...entry, paths: pm.resolveProfile(entry.id) };
}

function fakeIo() {
  const emitted = [];
  return {
    emitted,
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };
}

function markdownFiles(id) {
  const paths = pm.resolveProfile(id);
  return notifications.list(paths);
}

beforeEach(() => {
  watcher.reset();
});

test('la primera pasada establece línea base sin notificar', () => {
  const project = makeProject();
  fs.writeFileSync(path.join(project, 'docs', 'existente.md'), '# Existente');
  const profile = makeProfile('Watcher base', {
    projectPath: project,
    notifications: { enabled: true, docs: true, testFailures: true },
  });

  const io = fakeIo();
  const created = watcher.runCycle(io);

  assert.deepStrictEqual(created, []);
  assert.deepStrictEqual(markdownFiles(profile.id), []);
  assert.deepStrictEqual(io.emitted, []);
});

test('un .md nuevo genera docs_new y se emite a la sala del perfil', () => {
  const project = makeProject();
  const profile = makeProfile('Watcher nuevo', {
    projectPath: project,
    notifications: { enabled: true, docs: true, testFailures: true },
  });
  const io = fakeIo();

  watcher.runCycle(io); // línea base

  fs.writeFileSync(path.join(project, 'docs', 'guia.md'), '# Guía');
  const created = watcher.runCycle(io);

  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].type, 'docs_new');
  assert.strictEqual(created[0].severity, 'info');
  assert.strictEqual(created[0].title, 'Nuevo documento: guia.md');
  assert.strictEqual(created[0].data.path, 'guia.md');

  const stored = markdownFiles(profile.id);
  assert.strictEqual(stored.length, 1);
  assert.strictEqual(stored[0].id, created[0].id);

  assert.strictEqual(io.emitted.length, 1);
  assert.strictEqual(io.emitted[0].room, `profile:${profile.id}`);
  assert.strictEqual(io.emitted[0].event, 'notification:new');
  assert.strictEqual(io.emitted[0].payload.id, created[0].id);
});

test('el mismo archivo no se notifica dos veces', () => {
  const project = makeProject();
  const profile = makeProfile('Watcher duplicado', {
    projectPath: project,
    notifications: { enabled: true, docs: true, testFailures: true },
  });
  watcher.runCycle(fakeIo());

  fs.writeFileSync(path.join(project, 'docs', 'unico.md'), '# Uno');
  assert.strictEqual(watcher.runCycle(fakeIo()).length, 1);
  assert.strictEqual(watcher.runCycle(fakeIo()).length, 0);
  assert.strictEqual(markdownFiles(profile.id).length, 1);
});

test('detecta documentación en subcarpetas', () => {
  const project = makeProject();
  const profile = makeProfile('Watcher subcarpeta', {
    projectPath: project,
    notifications: { enabled: true, docs: true, testFailures: true },
  });
  watcher.runCycle(fakeIo());

  fs.mkdirSync(path.join(project, 'docs', 'api'));
  fs.writeFileSync(path.join(project, 'docs', 'api', 'endpoints.md'), '# API');
  const created = watcher.runCycle(fakeIo());

  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].data.path, 'api/endpoints.md');
});

test('enabled: false no crea notificaciones', () => {
  const project = makeProject();
  const profile = makeProfile('Watcher off', {
    projectPath: project,
    notifications: { enabled: false, docs: true, testFailures: true },
  });
  watcher.runCycle(fakeIo());
  fs.writeFileSync(path.join(project, 'docs', 'nueva.md'), '# Nueva');

  assert.deepStrictEqual(watcher.runCycle(fakeIo()), []);
  assert.deepStrictEqual(markdownFiles(profile.id), []);
});

test('docs: false no crea notificaciones de documentación', () => {
  const project = makeProject();
  const profile = makeProfile('Watcher docs off', {
    projectPath: project,
    notifications: { enabled: true, docs: false, testFailures: true },
  });
  watcher.runCycle(fakeIo());
  fs.writeFileSync(path.join(project, 'docs', 'nueva.md'), '# Nueva');

  assert.deepStrictEqual(watcher.runCycle(fakeIo()), []);
  assert.deepStrictEqual(markdownFiles(profile.id), []);
});

test('raíz de docs inexistente omite el perfil sin error', () => {
  const project = makeProject({ docs: false });
  const profile = makeProfile('Watcher sin docs', {
    projectPath: project,
    notifications: { enabled: true, docs: true, testFailures: true },
  });
  fs.writeFileSync(path.join(project, 'suelto.md'), '# Suelto');

  assert.deepStrictEqual(watcher.runCycle(fakeIo()), []);
  assert.deepStrictEqual(markdownFiles(profile.id), []);
});

test('perfil sin proyecto configurado se omite', () => {
  const profile = makeProfile('Watcher sin proyecto', {
    projectPath: '',
    notifications: { enabled: true, docs: true, testFailures: true },
  });

  assert.deepStrictEqual(watcher.runCycle(fakeIo()), []);
  assert.deepStrictEqual(markdownFiles(profile.id), []);
});

test('intervalMs usa default, mínimo y variable de entorno', () => {
  const previous = process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS;

  delete process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS;
  assert.strictEqual(watcher.intervalMs(), watcher.DEFAULT_INTERVAL_MS);

  process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS = '1000';
  assert.strictEqual(watcher.intervalMs(), watcher.MIN_INTERVAL_MS);

  process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS = '45000';
  assert.strictEqual(watcher.intervalMs(), 45000);

  if (previous === undefined) delete process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS;
  else process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS = previous;
});
