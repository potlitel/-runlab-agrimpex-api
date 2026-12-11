const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const router = require('./docs');

function write(file, content = '# doc\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
}

function setup(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-route-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.profile = { id: 'p1', config: configPath };
    next();
  });
  app.use('/api/tests/docs', router);
  const srv = http.createServer(app);
  srv.dir = dir;
  srv.configPath = configPath;
  return srv;
}

function req(srv, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({
      ...srv.address(),
      method,
      path: urlPath,
      headers: payload
        ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
        : {},
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null, headers: res.headers }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

async function withServer(srv, fn) {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(); } finally { srv.close(); }
}

test('GET /api/tests/docs lista archivos recursivos y metadatos', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-route-project-'));
  const project = path.join(root, 'project');
  write(path.join(project, 'docs', 'README.md'), '# root');
  write(path.join(project, 'docs', 'guia', 'uso.md'), '# uso');
  write(path.join(project, 'docs', 'guia', 'detalle', 'API.MD'), '# api');
  write(path.join(project, 'docs', 'nota.txt'), 'nope');

  const srv = setup({ projectPath: project });
  await withServer(srv, async () => {
    const res = await req(srv, 'GET', '/api/tests/docs');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'ok');
    assert.strictEqual(res.body.source, 'autodetected');
    assert.strictEqual(res.body.markdownCount, 3);
    assert.deepStrictEqual(
      res.body.files.map((f) => f.relativePath),
      ['README.md', 'guia/detalle/API.MD', 'guia/uso.md']
    );
    const file = res.body.files[0];
    assert.ok(file.name);
    assert.ok(file.path);
    assert.ok(file.size >= 0);
    assert.ok(file.mtime);
    assert.strictEqual(file.extension, '.md');
  });
});

test('GET /api/tests/docs devuelve estado accionable con raíz ausente', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-route-missing-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });

  const srv = setup({ projectPath: project });
  await withServer(srv, async () => {
    const res = await req(srv, 'GET', '/api/tests/docs');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'docs-root-missing');
    assert.strictEqual(res.body.error, 'docs-root-missing');
    assert.strictEqual(res.body.exists, false);
    assert.deepStrictEqual(res.body.files, []);
  });
});

test('GET /content devuelve contenido y rechaza traversal/no Markdown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-route-content-'));
  const project = path.join(root, 'project');
  write(path.join(project, 'docs', 'guia', 'uso.md'), '# Uso\n');
  write(path.join(project, 'docs', 'secreto.txt'), 'x');

  const srv = setup({ projectPath: project });
  await withServer(srv, async () => {
    const ok = await req(srv, 'GET', '/api/tests/docs/content?name=guia%2Fuso.md');
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.content, '# Uso\n');
    assert.strictEqual(ok.body.relativePath, 'guia/uso.md');
    assert.strictEqual(ok.body.source, 'autodetected');

    const traversal = await req(srv, 'GET', '/api/tests/docs/content?name=..%2F..%2Fetc%2Fpasswd.md');
    assert.strictEqual(traversal.status, 400);
    assert.strictEqual(traversal.body.error, 'invalid-path');

    const nonMd = await req(srv, 'GET', '/api/tests/docs/content?name=secreto.txt');
    assert.strictEqual(nonMd.status, 400);
    assert.strictEqual(nonMd.body.error, 'not-markdown');
  });
});

test('POST /scan usa docsPath de la petición sin persistirlo', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-route-scan-'));
  const project = path.join(root, 'project');
  write(path.join(project, 'documentacion', 'a.md'));
  write(path.join(project, 'docs', 'b.md'));

  const srv = setup({ projectPath: project });
  const before = fs.readFileSync(srv.configPath, 'utf-8');
  await withServer(srv, async () => {
    const res = await req(srv, 'POST', '/api/tests/docs/scan', {
      docsPath: 'documentacion',
      projectPath: '/tmp/otro',
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'ok');
    assert.strictEqual(res.body.source, 'configured');
    assert.strictEqual(res.body.rootRelative, 'documentacion');
    assert.strictEqual(res.body.markdownCount, 1);
    assert.strictEqual(res.body.files[0].relativePath, 'a.md');
  });
  assert.strictEqual(fs.readFileSync(srv.configPath, 'utf-8'), before);
});

test('GET /scan valida la ruta guardada', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-route-getscan-'));
  const project = path.join(root, 'project');
  write(path.join(project, 'documentacion', 'a.md'));

  const srv = setup({ projectPath: project, docsPath: 'documentacion' });
  await withServer(srv, async () => {
    const res = await req(srv, 'GET', '/api/tests/docs/scan');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'ok');
    assert.strictEqual(res.body.source, 'configured');
    assert.strictEqual(res.body.docsPath, 'documentacion');
    assert.strictEqual(res.body.markdownCount, 1);
  });
});
