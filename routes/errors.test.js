const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const testControl = require('../services/testControl');
const router = require('./errors');

function server(reportsDir, configPath) {
  const app = express();
  app.use((req, res, next) => {
    req.profile = { id: 'p1', reportsDir, config: configPath };
    next();
  });
  app.use('/api/errors', router);
  return http.createServer(app);
}

function req(srv, urlPath) {
  return new Promise((resolve, reject) => {
    const r = http.request({ ...srv.address(), method: 'GET', path: urlPath }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject);
    r.end();
  });
}

test('3.2 /errors/images incluye evidencias de una corrida de agente', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-errors-route-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({}));

  const report = {
    id: 'agent_errors_1',
    timestamp: new Date().toISOString(),
    project: 'firefox',
    summary: { total: 1, failed: 1 },
    tests: [{
      id: 'checkout.spec.ts::paga con tarjeta',
      project: 'firefox',
      status: 'failed',
      attachments: [{
        name: 'fallo.png',
        assetPath: 'fallo.png',
        contentType: 'image/png',
      }],
    }],
  };
  const saved = testControl.persistArtifacts(dir, 'agent_errors_1', {
    files: [
      { path: 'agent_errors_1.json', data: Buffer.from(JSON.stringify(report)).toString('base64') },
      { path: 'agent_errors_1/assets/fallo.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
    ],
  });
  assert.equal(saved.saved.length, 2);

  const srv = server(dir, configPath);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const res = await req(srv, '/api/errors/images');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.counts.reports, 1);
    const item = body.items.find((i) => i.name === 'fallo.png');
    assert.ok(item, 'la imagen del agente aparece en la galería');
    assert.equal(item.source, 'report');
    assert.equal(item.reportId, 'agent_errors_1');
    assert.equal(item.testId, 'checkout.spec.ts::paga con tarjeta');
    assert.equal(item.project, 'firefox');
    assert.equal(item.url, '/api/reports/agent_errors_1/assets/fallo.png');
  } finally {
    srv.close();
  }
});
