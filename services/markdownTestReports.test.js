const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const reports = require('./markdownTestReports');

function tmp(prefix = 'markdown-reports-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, content = '# report\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
}

function touch(file, ms) {
  fs.utimesSync(file, new Date(ms), new Date(ms));
}

test('globToRegExp soporta *, ** y ?', () => {
  assert.ok(reports.globToRegExp('/p/reports/**/*.md').test('/p/reports/a/b/c.md'));
  assert.ok(reports.globToRegExp('/p/reports/**/*.md').test('/p/reports/c.md'));
  assert.ok(reports.globToRegExp('/p/reports/*.md').test('/p/reports/c.md'));
  assert.ok(!reports.globToRegExp('/p/reports/*.md').test('/p/reports/a/c.md'));
  assert.ok(reports.globToRegExp('/p/test-report-?.md').test('/p/test-report-1.md'));
  assert.ok(!reports.globToRegExp('/p/test-report-?.md').test('/p/test-report-12.md'));
});

test('safeMarkdownName sanea separadores, NUL, .., espacios y extensión', () => {
  assert.strictEqual(reports.safeMarkdownName('nombre con espacios.md'), 'nombre-con-espacios.md');
  assert.strictEqual(reports.safeMarkdownName('../evil.md'), 'evil.md');
  assert.strictEqual(reports.safeMarkdownName('/tmp/evil.md'), 'evil.md');
  assert.strictEqual(reports.safeMarkdownName('a\\b\\c.md'), 'c.md');
  assert.strictEqual(reports.safeMarkdownName('a\0b.md'), 'ab.md');
  assert.strictEqual(reports.safeMarkdownName('.md'), 'test-report.md');
  assert.strictEqual(reports.safeMarkdownName(''), 'test-report.md');
  assert.strictEqual(reports.safeMarkdownName('REPORT.MD'), 'REPORT.md');
  assert.strictEqual(reports.safeMarkdownName('..'), 'test-report.md');
});

test('findMarkdownTestReport encuentra un archivo .md explícito', () => {
  const root = tmp();
  write(path.join(root, 'reports', 'resultado.md'), '# ok');
  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/resultado.md',
    startedAt: Date.now(),
  });
  assert.strictEqual(found.ok, true);
  assert.strictEqual(found.relativeSourcePath, 'reports/resultado.md');
  assert.strictEqual(found.source, 'configured');
});

test('findMarkdownTestReport acepta ruta absoluta contenida', () => {
  const root = tmp();
  const file = path.join(root, 'reports', 'resultado.md');
  write(file);
  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: file,
    startedAt: Date.now(),
  });
  assert.strictEqual(found.ok, true);
  assert.strictEqual(found.relativeSourcePath, 'reports/resultado.md');
});

test('findMarkdownTestReport elige el más reciente en una carpeta', () => {
  const root = tmp();
  const a = path.join(root, 'reports', 'markdown', 'a.md');
  const b = path.join(root, 'reports', 'markdown', 'sub', 'b.md');
  write(a);
  write(b);
  touch(a, Date.now() - 10000);
  touch(b, Date.now());

  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/markdown',
    startedAt: Date.now(),
  });
  assert.strictEqual(found.ok, true);
  assert.strictEqual(found.relativeSourcePath, 'reports/markdown/sub/b.md');
});

test('findMarkdownTestReport desempata por ruta lexicográfica', () => {
  const root = tmp();
  const a = path.join(root, 'reports', 'a.md');
  const b = path.join(root, 'reports', 'b.md');
  write(a);
  write(b);
  const ms = Date.now() - 1000;
  touch(a, ms);
  touch(b, ms);

  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/*.md',
    startedAt: Date.now(),
  });
  assert.strictEqual(found.ok, true);
  assert.strictEqual(found.relativeSourcePath, 'reports/a.md');
});

test('findMarkdownTestReport usa patrones convencionales sin testReportPath', () => {
  const root = tmp();
  write(path.join(root, 'reports', 'test-report.md'), '# ok');
  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: '',
    startedAt: Date.now() - 60000,
  });
  assert.strictEqual(found.ok, true);
  assert.strictEqual(found.source, 'autodetected');
  assert.ok(found.relativeSourcePath.endsWith('test-report.md'));
});

test('findMarkdownTestReport no devuelve reportes autodetectados previos a la corrida', () => {
  const root = tmp();
  const file = path.join(root, 'reports', 'test-report.md');
  write(file);
  touch(file, Date.now() - 120000);
  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: '',
    startedAt: Date.now(),
  });
  assert.strictEqual(found.ok, false);
  assert.strictEqual(found.error, 'not-found');
});

test('findMarkdownTestReport rechaza traversal, fuera de raíz y NUL', () => {
  const root = tmp();
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: '../x.md',
  }).error, 'invalid-path');
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/../../x.md',
  }).error, 'invalid-path');
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: '/tmp/x.md',
  }).error, 'outside-root');
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'x\0.md',
  }).error, 'invalid-path');
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: '',
    testReportPath: 'x.md',
  }).error, 'not-configured');
});

test('findMarkdownTestReport rechaza extensiones no Markdown y no encontrados', () => {
  const root = tmp();
  write(path.join(root, 'reports', 'resultado.md'));
  write(path.join(root, 'reports', 'resultado.txt'));
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/resultado.txt',
  }).error, 'not-markdown');
  assert.strictEqual(reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/nope.md',
  }).error, 'not-found');
});

test('findMarkdownTestReport omite symlinks externos', (t) => {
  const root = tmp();
  const outside = folderOutside(root);
  write(path.join(outside, 'secret.md'));
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  try {
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'reports', 'link.md'));
  } catch {
    t.skip('El entorno no permite crear symlinks');
    return;
  }
  const found = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/link.md',
  });
  assert.strictEqual(found.ok, false);
  assert.strictEqual(found.error, 'outside-root');
});

test('attachMarkdownTestReport copia a markdown/ sin sobrescribir y registra metadatos', () => {
  const root = tmp();
  const sourceFile = path.join(root, 'reports', 'nombre con espacios.md');
  write(sourceFile, '# reporte\n');
  const source = reports.findMarkdownTestReport({
    projectPath: root,
    testReportPath: 'reports/nombre con espacios.md',
  });
  const runAssetsDir = path.join(root, 'run', 'assets');
  const report = { id: 'r1', summary: {}, tests: [] };

  const first = reports.attachMarkdownTestReport(report, { source, runAssetsDir });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.attachment.assetPath, 'markdown/nombre-con-espacios.md');
  assert.strictEqual(first.attachment.contentType, 'text/markdown; charset=utf-8');
  assert.strictEqual(first.attachment.originalName, 'nombre con espacios.md');
  assert.strictEqual(report.markdownReportPath, 'markdown/nombre-con-espacios.md');
  assert.strictEqual(report.summary.markdownReport.assetPath, 'markdown/nombre-con-espacios.md');
  assert.strictEqual(
    fs.readFileSync(path.join(runAssetsDir, 'markdown', 'nombre-con-espacios.md'), 'utf-8'),
    '# reporte\n'
  );
  assert.strictEqual(fs.readFileSync(sourceFile, 'utf-8'), '# reporte\n');

  const second = reports.attachMarkdownTestReport({ id: 'r2', summary: {} }, { source, runAssetsDir });
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.attachment.assetPath, 'markdown/nombre-con-espacios-1.md');
});

test('attachMarkdownTestReport rechaza tamaño excesivo y aplica diagnóstico', () => {
  const root = tmp();
  const sourceFile = path.join(root, 'reports', 'big.md');
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  const fd = fs.openSync(sourceFile, 'w');
  fs.ftruncateSync(fd, reports.MARKDOWN_REPORT_MAX_BYTES + 1);
  fs.closeSync(fd);

  const source = {
    ok: true,
    sourcePath: sourceFile,
    relativeSourcePath: 'reports/big.md',
    source: 'configured',
    sourcePattern: 'reports/big.md',
  };
  const report = { id: 'r1', summary: {} };
  const result = reports.attachMarkdownTestReport(report, {
    source,
    runAssetsDir: path.join(root, 'run', 'assets'),
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'too-large');

  reports.applyMarkdownReportDiagnostic(report, result);
  assert.strictEqual(report.markdownReport, null);
  assert.strictEqual(report.markdownReportStatus, 'too-large');
  assert.strictEqual(report.markdownReportError, 'too-large');
  assert.strictEqual(report.markdownReportDiagnostic.error, 'too-large');
  assert.strictEqual(report.summary.markdownReportPath, null);
});

test('applyMarkdownReportMetadata expone alias canónicos', () => {
  const report = { id: 'r1', summary: { total: 1 } };
  const attachment = {
    name: 'x.md',
    assetPath: 'markdown/x.md',
    size: 10,
    mtime: '2026-01-01T00:00:00.000Z',
    source: 'configured',
  };
  reports.applyMarkdownReportMetadata(report, attachment);
  assert.deepStrictEqual(report.markdownReport, attachment);
  assert.strictEqual(report.markdownReportPath, 'markdown/x.md');
  assert.strictEqual(report.markdownReportName, 'x.md');
  assert.strictEqual(report.markdownReportSize, 10);
  assert.strictEqual(report.markdownReportSource, 'configured');
  assert.strictEqual(report.markdownReportStatus, 'attached');
  assert.strictEqual(report.summary.total, 1);
  assert.deepStrictEqual(report.summary.markdownReport, attachment);
});

function folderOutside(root) {
  const dir = path.join(path.dirname(root), `${path.basename(root)}-outside`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
