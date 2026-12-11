const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { checkApp } = require('./appRuntimeHealth');

async function serve(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test('healthExpected=http considera running respuestas 401/404 y no devuelve el body', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ token: 'no-debe-filtrarse' }));
  });
  const port = await serve(server);
  try {
    const app = { healthUrl: `http://127.0.0.1:${port}`, healthExpected: 'http' };
    const result = await checkApp(app);
    assert.strictEqual(result.status, 'running');
    assert.ok(result.checkedAt);
    assert.ok(!JSON.stringify(result).includes('no-debe-filtrarse'));
  } finally {
    await close(server);
  }
});

test('healthExpected=2xx rechaza 401 y acepta 200', async () => {
  let code = 401;
  const server = http.createServer((_req, res) => {
    res.writeHead(code);
    res.end('body');
  });
  const port = await serve(server);
  try {
    const app = { healthUrl: `http://127.0.0.1:${port}`, healthExpected: '2xx' };
    assert.strictEqual((await checkApp(app)).status, 'down');
    code = 204;
    assert.strictEqual((await checkApp(app)).status, 'running');
  } finally {
    await close(server);
  }
});

test('healthExpected=json valida JSON mínimo sin retransmitirlo', async () => {
  let body = '{"ok":true}';
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });
  const port = await serve(server);
  try {
    const app = { healthUrl: `http://127.0.0.1:${port}/status`, healthExpected: 'json' };
    assert.strictEqual((await checkApp(app)).status, 'running');
    body = '<html>no json</html>';
    const bad = await checkApp(app);
    assert.strictEqual(bad.status, 'down');
    assert.ok(!JSON.stringify(bad).includes('no json'));
  } finally {
    await close(server);
  }
});

test('connection refused y timeout terminan en down sin quedar pendientes', async () => {
  const refused = await checkApp({
    healthUrl: 'http://127.0.0.1:1',
    healthExpected: 'http',
  }, { timeoutMs: 200 });
  assert.strictEqual(refused.status, 'down');
  assert.match(refused.lastError, /conexión rechazada/);

  const slow = http.createServer((_req, _res) => {
    // Nunca responde: la comprobación debe abortar.
  });
  const port = await serve(slow);
  try {
    const timed = await checkApp({ healthUrl: `http://127.0.0.1:${port}` }, { timeoutMs: 40 });
    assert.strictEqual(timed.status, 'down');
    assert.match(timed.lastError, /timeout/);
  } finally {
    slow.closeAllConnections();
    await close(slow);
  }
});

test('HTTPS local autofirmado se acepta sólo en la request', async () => {
  const originalTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-app-health-tls-'));
  const keyPath = path.join(tlsDir, 'local-key.pem');
  const certPath = path.join(tlsDir, 'local-cert.pem');
  let server = null;
  try {
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey', 'rsa:2048',
      '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '1',
      '-subj', '/CN=localhost',
    ], { stdio: 'ignore' });

    server = https.createServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    }, (_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const port = await serve(server);
    const result = await checkApp({ healthUrl: `https://localhost:${port}`, healthExpected: '2xx' });
    assert.strictEqual(result.status, 'running');
    assert.strictEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, originalTls);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      if (server.listening) await close(server);
    }
    fs.rmSync(tlsDir, { recursive: true, force: true });
    if (originalTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = originalTls;
  }
});

test('URL no HTTP(S) queda not-configured sin hacer request', async () => {
  const result = await checkApp({ healthUrl: 'file:///etc/passwd' });
  assert.strictEqual(result.status, 'not-configured');
  assert.match(result.lastError, /http/);
});
