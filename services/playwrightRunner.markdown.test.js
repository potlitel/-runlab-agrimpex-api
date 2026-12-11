const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('./playwrightRunner');

function tmp(prefix = 'runner-markdown-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Crea un comando falso que escribe el Markdown de la suite y termina. */
function fakeRunner(project, filename = 'test-report.md') {
  const script = path.join(project, 'fake-playwright.js');
  fs.writeFileSync(script, `
const fs = require('fs');
const path = require('path');
const dir = path.join(process.cwd(), 'reports');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, ${JSON.stringify(filename)}), '# Reporte generado\\n');
`, 'utf-8');
  return `node ${script}`;
}

test('runTests adjunta el reporte Markdown cuando testReportEnabled=true', async () => {
  const project = tmp('runner-md-project-');
  const reportsDir = tmp('runner-md-reports-');
  const command = fakeRunner(project);

  const result = await runTests(
    null,
    'p-md',
    [],
    project,
    command,
    {},
    {},
    reportsDir,
    {
      reportId: 'report_md_1',
      testReportEnabled: true,
      testReportPath: 'reports/test-report.md',
    }
  );

  assert.strictEqual(result.reportId, 'report_md_1');
  const saved = JSON.parse(
    fs.readFileSync(path.join(reportsDir, 'report_md_1.json'), 'utf-8')
  );
  assert.strictEqual(saved.markdownReportStatus, 'attached');
  assert.strictEqual(saved.markdownReportPath, 'markdown/test-report.md');
  assert.strictEqual(saved.markdownReport.assetPath, 'markdown/test-report.md');
  assert.strictEqual(saved.summary.markdownReportPath, 'markdown/test-report.md');
  assert.ok(
    fs.existsSync(path.join(reportsDir, 'report_md_1', 'assets', 'markdown', 'test-report.md'))
  );
});

test('runTests no busca Markdown cuando testReportEnabled está ausente o false', async () => {
  const project = tmp('runner-md-disabled-project-');
  const reportsDir = tmp('runner-md-disabled-reports-');
  const command = fakeRunner(project);

  await runTests(null, 'p-md-off', [], project, command, {}, {}, reportsDir, {
    reportId: 'report_md_off',
  });
  const saved = JSON.parse(
    fs.readFileSync(path.join(reportsDir, 'report_md_off.json'), 'utf-8')
  );
  assert.strictEqual(saved.markdownReport, undefined);
  assert.strictEqual(saved.markdownReportStatus, undefined);
});

test('runTests registra diagnóstico no bloqueante si no hay reporte Markdown', async () => {
  const project = tmp('runner-md-missing-project-');
  const reportsDir = tmp('runner-md-missing-reports-');
  const command = fakeRunner(project);

  const result = await runTests(
    null,
    'p-md-missing',
    [],
    project,
    command,
    {},
    {},
    reportsDir,
    {
      reportId: 'report_md_missing',
      testReportEnabled: true,
      testReportPath: 'reports/inexistente.md',
    }
  );

  // La corrida sigue produciendo su resultado normal.
  assert.ok(result.reportId);
  assert.ok(result.summary);
  const saved = JSON.parse(
    fs.readFileSync(path.join(reportsDir, 'report_md_missing.json'), 'utf-8')
  );
  assert.strictEqual(saved.markdownReport, null);
  assert.strictEqual(saved.markdownReportStatus, 'not-found');
  assert.strictEqual(saved.markdownReportError, 'not-found');
  assert.strictEqual(saved.markdownReportDiagnostic.error, 'not-found');
});
