const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const docs = require('./markdownDocs');

function tmp(prefix = 'markdown-docs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, content = '# doc\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
}

test('resolveDocsRoot autodetecta docs/ y devuelve source autodetected', () => {
  const root = tmp();
  const project = path.join(root, 'project');
  write(path.join(project, 'docs', 'README.md'), '# Hola\n');

  const info = docs.resolveDocsRoot({ projectPath: project, docsPath: '' });
  assert.strictEqual(info.status, 'ok');
  assert.strictEqual(info.source, 'autodetected');
  assert.strictEqual(info.rootRelative, 'docs');
  assert.strictEqual(info.exists, true);
  assert.strictEqual(info.isDirectory, true);
  assert.strictEqual(info.readable, true);
});

test('resolveDocsRoot acepta docsPath relativa y absoluta dentro del proyecto', () => {
  const root = tmp();
  const project = path.join(root, 'project');
  write(path.join(project, 'documentacion', 'manuales', 'uso.md'));

  const relative = docs.resolveDocsRoot({
    projectPath: project,
    docsPath: 'documentacion/manuales',
  });
  assert.strictEqual(relative.status, 'ok');
  assert.strictEqual(relative.source, 'configured');
  assert.strictEqual(relative.rootRelative, 'documentacion/manuales');

  const absolute = docs.resolveDocsRoot({
    projectPath: project,
    docsPath: path.join(project, 'documentacion', 'manuales'),
  });
  assert.strictEqual(absolute.status, 'ok');
  assert.strictEqual(absolute.source, 'configured');
});

test('resolveDocsRoot rechaza traversal, NUL y rutas fuera del proyecto', () => {
  const root = tmp();
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });

  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: '../docs' }).error,
    'invalid-path'
  );
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: 'docs/../../x' }).error,
    'invalid-path'
  );
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: 'docs\0x' }).error,
    'invalid-path'
  );
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: path.join(root, 'outside') }).error,
    'docs-root-outside-project'
  );
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: 'C:\\x' }).error,
    'docs-root-outside-project'
  );
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: '\\\\server\\share' }).error,
    'docs-root-outside-project'
  );
});

test('resolveDocsRoot no confunde docs con docs2 ni docs-private', () => {
  const root = tmp();
  const project = path.join(root, 'project');
  write(path.join(project, 'docs2', 'a.md'));
  write(path.join(project, 'docs-private', 'b.md'));

  const docs2 = docs.resolveDocsRoot({ projectPath: project, docsPath: 'docs2' });
  assert.strictEqual(docs2.status, 'ok');
  assert.strictEqual(docs2.rootRelative, 'docs2');

  const priv = docs.resolveDocsRoot({ projectPath: project, docsPath: 'docs-private' });
  assert.strictEqual(priv.status, 'ok');
  assert.strictEqual(priv.rootRelative, 'docs-private');
});

test('resolveDocsRoot distingue raíz inexistente, archivo y proyecto ausente', () => {
  const root = tmp();
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });

  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: '' }).status,
    'docs-root-missing'
  );

  write(path.join(project, 'docs.md'), '# x');
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: project, docsPath: 'docs.md' }).status,
    'docs-root-not-directory'
  );

  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: path.join(root, 'nope'), docsPath: '' }).status,
    'project-missing'
  );
  assert.strictEqual(
    docs.resolveDocsRoot({ projectPath: '', docsPath: '' }).status,
    'project-not-configured'
  );
});

test('scanMarkdownRoot lista recursivamente .md y .MD, ordena y omite no Markdown', () => {
  const root = tmp();
  const docsRoot = path.join(root, 'docs');
  write(path.join(docsRoot, 'README.md'), '# root');
  write(path.join(docsRoot, 'guia', 'uso.md'), '# uso');
  write(path.join(docsRoot, 'guia', 'detalle', 'API.MD'), '# api');
  write(path.join(docsRoot, 'nota.txt'), 'texto');
  write(path.join(docsRoot, 'node_modules', 'pkg', 'ignored.md'));
  write(path.join(docsRoot, '.git', 'ignored.md'));
  write(path.join(docsRoot, 'dist', 'ignored.md'));

  const result = docs.scanMarkdownRoot(docsRoot, { origin: 'docs' });
  assert.deepStrictEqual(
    result.files.map((f) => f.relativePath),
    ['README.md', 'guia/detalle/API.MD', 'guia/uso.md']
  );
  const api = result.files.find((f) => f.relativePath === 'guia/detalle/API.MD');
  assert.strictEqual(api.name, 'API.MD');
  assert.strictEqual(api.extension, '.MD');
  assert.ok(api.size > 0);
  assert.ok(api.mtime);
  assert.strictEqual(api.origin, 'docs');
});

test('scanMarkdownRoot devuelve lista vacía sin crear carpetas', () => {
  const root = tmp();
  const docsRoot = path.join(root, 'docs');
  fs.mkdirSync(docsRoot);
  const before = fs.readdirSync(docsRoot);
  const result = docs.scanMarkdownRoot(docsRoot);
  assert.deepStrictEqual(result.files, []);
  assert.strictEqual(result.truncated, false);
  assert.deepStrictEqual(fs.readdirSync(docsRoot), before);
});

test('scanMarkdownRoot omite symlinks externos y acepta internos', (t) => {
  const root = tmp();
  const docsRoot = path.join(root, 'docs');
  const outside = path.join(root, 'outside');
  write(path.join(docsRoot, 'real.md'), '# real');
  write(path.join(outside, 'secret.md'), '# secret');
  try {
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(docsRoot, 'external.md'));
    fs.symlinkSync(path.join(docsRoot, 'real.md'), path.join(docsRoot, 'internal.md'));
  } catch {
    t.skip('El entorno no permite crear symlinks');
    return;
  }
  const result = docs.scanMarkdownRoot(docsRoot);
  const paths = result.files.map((f) => f.relativePath);
  assert.ok(paths.includes('real.md'));
  assert.ok(paths.includes('internal.md'));
  assert.ok(!paths.includes('external.md'));
  assert.ok(result.warnings.some((w) => w.includes('external.md')));
});

test('readMarkdownFile lee contenido y metadatos, incluyendo .MD', () => {
  const root = tmp();
  write(path.join(root, 'guia', 'uso.md'), '# Uso\n\nTexto');
  write(path.join(root, 'guia', 'API.MD'), '# API');

  const a = docs.readMarkdownFile(root, 'guia/uso.md', { docsPath: 'docs' });
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.content, '# Uso\n\nTexto');
  assert.strictEqual(a.path, 'guia/uso.md');
  assert.strictEqual(a.relativePath, 'guia/uso.md');
  assert.strictEqual(a.encoding, 'utf-8');
  assert.strictEqual(a.name, 'uso.md');
  assert.ok(a.size > 0);

  const b = docs.readMarkdownFile(root, 'guia/API.MD');
  assert.strictEqual(b.ok, true);
  assert.strictEqual(b.content, '# API');
});

test('readMarkdownFile rechaza traversal, absolutas, NUL y no Markdown', () => {
  const root = tmp();
  write(path.join(root, 'a.md'));
  write(path.join(root, 'a.txt'));

  assert.strictEqual(docs.readMarkdownFile(root, '../a.md').error, 'invalid-path');
  assert.strictEqual(docs.readMarkdownFile(root, '/etc/passwd.md').error, 'invalid-path');
  assert.strictEqual(docs.readMarkdownFile(root, 'a\0.md').error, 'invalid-path');
  assert.strictEqual(docs.readMarkdownFile(root, 'a.txt').error, 'not-markdown');
  assert.strictEqual(docs.readMarkdownFile(root, '').error, 'invalid-path');
  assert.strictEqual(docs.readMarkdownFile(root, 'missing.md').error, 'file-not-found');
  assert.strictEqual(docs.readMarkdownFile(root, '.').error, 'invalid-path');
});

test('readMarkdownFile rechaza directorios, contenido vacío es válido y aplica límite', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'dir.md'));
  write(path.join(root, 'empty.md'), '');
  write(path.join(root, 'big.md'), 'x'.repeat(64));

  assert.strictEqual(docs.readMarkdownFile(root, 'dir.md').error, 'not-markdown');
  const empty = docs.readMarkdownFile(root, 'empty.md');
  assert.strictEqual(empty.ok, true);
  assert.strictEqual(empty.content, '');

  const tooLarge = docs.readMarkdownFile(root, 'big.md', { maxBytes: 10 });
  assert.strictEqual(tooLarge.error, 'file-too-large');
});

test('readMarkdownFile permite symlink interno y bloquea symlink externo', (t) => {
  const root = tmp();
  const outside = path.join(root, '..', `${path.basename(root)}-outside`);
  fs.mkdirSync(outside, { recursive: true });
  write(path.join(root, 'real.md'), '# real');
  write(path.join(outside, 'secret.md'), '# secret');
  try {
    fs.symlinkSync(path.join(root, 'real.md'), path.join(root, 'internal.md'));
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'external.md'));
  } catch {
    t.skip('El entorno no permite crear symlinks');
    return;
  }
  assert.strictEqual(docs.readMarkdownFile(root, 'internal.md').content, '# real');
  assert.strictEqual(docs.readMarkdownFile(root, 'external.md').error, 'file-outside-root');
});

test('safeResolveInside y hasTraversal respetan el separador de raíz', () => {
  const root = path.resolve('/tmp/project');
  assert.strictEqual(docs.safeResolveInside(root, 'docs/a.md').ok, true);
  assert.strictEqual(docs.safeResolveInside(root, '../a.md').ok, false);
  assert.strictEqual(docs.safeResolveInside(root, '..\\a.md').ok, false);
  assert.strictEqual(docs.safeResolveInside(root, '/abs/a.md').ok, false);
  assert.strictEqual(docs.isInside(root, path.join(root, 'docs', 'a.md')), true);
  assert.strictEqual(docs.isInside(root, path.join(root, '..', 'project2', 'a.md')), false);
  assert.strictEqual(docs.hasTraversal('a/../b'), true);
  assert.strictEqual(docs.hasTraversal('a/..b'), false);
});
