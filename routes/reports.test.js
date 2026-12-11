const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const testControl = require('../services/testControl');
const router = require('./reports');

function server(reportsDir) {
  const app = express();
  app.use((req, res, next) => { req.profile = { id: 'p1', reportsDir }; next(); });
  app.use('/api/reports', router);
  return http.createServer(app);
}

function req(srv, urlPath) {
  return new Promise((resolve, reject) => {
    const r = http.request({ ...srv.address(), method: 'GET', path: urlPath }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
    });
    r.on('error', reject);
    r.end();
  });
}

test('3.2 /reports lista y sirve artefactos de una corrida remota', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-reports-route-'));
  const report = {
    id: 'agent_run42',
    timestamp: new Date().toISOString(),
    summary: { total: 2, passed: 2 },
    tests: [],
  };
  const saved = testControl.persistArtifacts(dir, 'agent_run42', {
    files: [
      { path: 'agent_run42.json', data: Buffer.from(JSON.stringify(report)).toString('base64') },
      { path: 'agent_run42/assets/capture.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
    ],
  });
  assert.equal(saved.saved.length, 2);

  const srv = server(dir);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const list = await req(srv, '/api/reports/');
    assert.equal(list.status, 200);
    const reports = JSON.parse(list.body);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].id, 'agent_run42');

    const detail = await req(srv, '/api/reports/agent_run42');
    assert.equal(detail.status, 200);
    assert.equal(JSON.parse(detail.body).summary.passed, 2);

    const asset = await req(srv, '/api/reports/agent_run42/assets/capture.png');
    assert.equal(asset.status, 200);
  } finally {
    srv.close();
  }
});

test('GET /reports propaga metadatos Markdown a lista, detalle y export', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-report-route-'));
  const assetDir = path.join(dir, 'r-md', 'assets', 'markdown');
  fs.mkdirSync(assetDir, { recursive: true });
  fs.writeFileSync(path.join(assetDir, 'reporte.md'), '# Reporte\n');
  const attachment = {
    name: 'reporte.md',
    assetPath: 'markdown/reporte.md',
    size: 11,
    mtime: '2026-01-01T00:00:00.000Z',
    source: 'configured',
    contentType: 'text/markdown; charset=utf-8',
  };
  const report = {
    id: 'r-md',
    timestamp: new Date().toISOString(),
    project: 'chromium',
    summary: { total: 1, passed: 1, markdownReport: attachment, markdownReportPath: 'markdown/reporte.md' },
    tests: [],
    markdownReport: attachment,
    markdownReportPath: 'markdown/reporte.md',
    markdownReportName: 'reporte.md',
    markdownReportSize: 11,
    markdownReportMtime: '2026-01-01T00:00:00.000Z',
    markdownReportSource: 'configured',
    markdownReportStatus: 'attached',
  };
  fs.writeFileSync(path.join(dir, 'r-md.json'), JSON.stringify(report));

  const srv = server(dir);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const list = JSON.parse((await req(srv, '/api/reports/')).body);
    assert.strictEqual(list[0].markdownReportPath, 'markdown/reporte.md');
    assert.strictEqual(list[0].markdownReportName, 'reporte.md');
    assert.strictEqual(list[0].summary.markdownReportPath, 'markdown/reporte.md');

    const detail = JSON.parse((await req(srv, '/api/reports/r-md')).body);
    assert.strictEqual(detail.markdownReport.assetPath, 'markdown/reporte.md');
    assert.strictEqual(detail.tests.length, 0);

    const exported = JSON.parse((await req(srv, '/api/reports/r-md/export')).body);
    assert.strictEqual(exported.markdownReportPath, 'markdown/reporte.md');
    assert.strictEqual(exported.summary.total, 1);

    const asset = await req(srv, '/api/reports/r-md/assets/markdown/reporte.md');
    assert.strictEqual(asset.status, 200);
    assert.match(asset.headers['content-type'], /text\/markdown/);

    const traversal = await req(srv, '/api/reports/r-md/assets/..%2F..%2Fetc%2Fpasswd');
    assert.ok(traversal.status === 403 || traversal.status === 404);
  } finally {
    srv.close();
  }
});
