// Descubrimiento y adjunto seguro de reportes Markdown generados por pruebas.
//
// - Sólo `.md` regulares dentro de `projectPath`.
// - `testReportPath` puede ser un archivo, una carpeta o un glob.
// - Nunca se sobrescriben assets: las colisiones se resuelven con sufijos.
// - Cualquier error se traduce en un diagnóstico no bloqueante.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  MARKDOWN_MAX_BYTES,
  isInside,
  realpath,
  isMarkdown,
  isAbsoluteLike,
  hasTraversal,
  toPosixRelative,
  scanMarkdownRoot,
} = require('./markdownDocs');

const MARKDOWN_REPORT_MAX_BYTES = MARKDOWN_MAX_BYTES;
const MARKDOWN_REPORT_SCAN_MAX_FILES = 500;
const MARKDOWN_REPORT_SCAN_MAX_DEPTH = 12;
const GENERATED_TOLERANCE_MS = 2000;

const DEFAULT_TEST_REPORT_PATTERNS = [
  'report.md',
  'test-report.md',
  'test-report-*.md',
  'reports/**/*.md',
  'test-results/**/*.md',
  'playwright-report/**/*.md',
];

const EXCLUDED_REPORT_DIRS = new Set([
  '.git',
  'node_modules',
  'docs',
  'dist',
  'build',
  'openspec',
]);

function diagnostic(error, extra = {}) {
  return {
    ok: false,
    status: error,
    error,
    message: extra.message || defaultMessage(error),
    source: extra.source || 'autodetected',
    sourcePattern: extra.sourcePattern || '',
    origin: 'playwright',
    checkedAt: new Date().toISOString(),
    ...extra,
  };
}

function defaultMessage(error) {
  const messages = {
    disabled: 'El reporte Markdown de pruebas está desactivado.',
    'not-configured': 'El perfil no tiene un proyecto configurado.',
    'not-found': 'No se encontró un reporte Markdown.',
    unreadable: 'El reporte Markdown no se puede leer.',
    'invalid-path': 'La ruta del reporte Markdown no es válida.',
    'outside-root': 'La ruta del reporte Markdown queda fuera del proyecto.',
    'too-large': 'El reporte Markdown supera el tamaño máximo permitido.',
    'not-ready': 'El reporte Markdown aún no está listo.',
    'read-error': 'No se pudo leer el reporte Markdown.',
    'scan-error': 'No se pudo escanear el reporte Markdown.',
    'copy-error': 'No se pudo copiar el reporte Markdown a los assets.',
    'not-markdown': 'El archivo encontrado no es Markdown (.md).',
    empty: 'El reporte Markdown está vacío.',
    unknown: 'No se pudo procesar el reporte Markdown.',
  };
  return messages[error] || messages.unknown;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Convierte un glob seguro (`*`, `**`, `?`) a RegExp anclada. */
function globToRegExp(pattern) {
  const normalized = String(pattern || '').replace(/\\/g, '/');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (c === '?') {
      out += '[^/]';
      continue;
    }
    out += escapeRegExp(c);
  }
  out += '$';
  return new RegExp(out, 'i');
}

function hasGlob(value) {
  return /[*?]/.test(String(value || ''));
}

/** Devuelve el prefijo estático (sin glob) y su carpeta base. */
function staticBase(patternAbs) {
  const text = String(patternAbs || '').replace(/\\/g, '/');
  const index = text.search(/[*?]/);
  const prefix = index === -1 ? text : text.slice(0, index);
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : path.posix.dirname(prefix);
  return base && base !== '.' ? path.resolve(base) : null;
}

function normalizePatternForMatch(patternAbs) {
  return String(patternAbs || '').replace(/\\/g, '/');
}

function candidateFromFile(rootReal, abs, stat) {
  const rel = toPosixRelative(rootReal, abs);
  return {
    ok: true,
    status: 'found',
    error: null,
    name: path.basename(abs),
    originalName: path.basename(abs),
    relativeSourcePath: rel,
    sourcePath: abs,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
  };
}

function newestCandidate(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const diff = (b.mtimeMs || 0) - (a.mtimeMs || 0);
    if (diff !== 0) return diff;
    return a.relativeSourcePath < b.relativeSourcePath
      ? -1
      : a.relativeSourcePath > b.relativeSourcePath ? 1 : 0;
  })[0];
}

function verifyCandidate(rootReal, abs, { requireSize = true } = {}) {
  let realFile;
  try {
    realFile = realpath(abs);
  } catch {
    return diagnostic('not-found');
  }
  if (!isInside(rootReal, realFile)) return diagnostic('outside-root');
  if (!isMarkdown(realFile) || !isMarkdown(abs)) return diagnostic('not-markdown');
  let stat;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return diagnostic('read-error');
  }
  if (!stat.isFile()) return diagnostic('not-markdown');
  if (requireSize && stat.size > MARKDOWN_REPORT_MAX_BYTES) return diagnostic('too-large');
  return candidateFromFile(rootReal, realFile, stat);
}

function scanCandidates(rootReal, baseAbs, options = {}) {
  const excludes = [
    ...(Array.isArray(options.excludeDirs) ? options.excludeDirs : []),
    ...(Array.isArray(options.excludeAbs) ? options.excludeAbs : []),
  ];
  // scanMarkdownRoot sólo excluye por nombre de carpeta; además filtramos por
  // ruta absoluta de assets/reports para no reutilizar salidas propias.
  const scanned = scanMarkdownRoot(baseAbs, {
    origin: 'playwright',
    maxFiles: MARKDOWN_REPORT_SCAN_MAX_FILES,
    maxDepth: MARKDOWN_REPORT_SCAN_MAX_DEPTH,
    excludeDirs: excludes,
  });
  const absExcludes = excludes
    .filter(Boolean)
    .map((dir) => path.resolve(dir));
  return scanned.files.filter((file) => {
    if (EXCLUDED_REPORT_DIRS.has(file.relativePath.split('/')[0])) return false;
    const absolute = path.resolve(baseAbs, file.relativePath);
    for (const excluded of absExcludes) {
      if (absolute === excluded || isInside(excluded, absolute)) return false;
    }
    return isMarkdown(file.relativePath);
  });
}

function relativeFromRoot(rootReal, file) {
  const abs = path.resolve(file.realpath || path.resolve(rootReal, file.relativePath));
  return toPosixRelative(rootReal, abs);
}

function matchesAnyPattern(rootReal, file, regexes) {
  const abs = path.resolve(file.realpath || path.resolve(rootReal, file.relativePath));
  const normalized = abs.replace(/\\/g, '/');
  return regexes.some((regex) => regex.test(normalized));
}

function publicCandidate(rootReal, file) {
  return {
    ok: true,
    status: 'found',
    error: null,
    name: file.name || path.basename(file.relativePath),
    originalName: file.name || path.basename(file.relativePath),
    relativeSourcePath: relativeFromRoot(rootReal, file),
    sourcePath: file.realpath || path.resolve(rootReal, file.relativePath),
    size: file.size,
    mtime: file.mtime,
    mtimeMs: file.mtimeMs,
  };
}

/**
 * Localiza el `.md` que corresponde a la corrida.
 * No copia nada; devuelve un candidato o un diagnóstico.
 */
function findMarkdownTestReport({
  projectPath,
  testReportPath,
  startedAt,
  runAssetsDir,
  reportsDir,
} = {}) {
  const rawProject = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!rawProject) return diagnostic('not-configured', { source: 'autodetected' });

  let projectRoot;
  try {
    projectRoot = realpath(path.resolve(rawProject));
  } catch {
    return diagnostic('not-configured', { source: 'autodetected' });
  }
  if (!isInside(projectRoot, projectRoot)) {
    return diagnostic('outside-root', { source: 'autodetected' });
  }

  const raw = typeof testReportPath === 'string' ? testReportPath.trim() : '';
  const configured = raw !== '';
  const source = configured ? 'configured' : 'autodetected';
  const sourcePattern = configured ? raw : DEFAULT_TEST_REPORT_PATTERNS.join(',');

  if (raw.includes('\0') || hasTraversal(raw)) {
    return diagnostic('invalid-path', { source, sourcePattern });
  }

  const excludeAbs = [runAssetsDir, reportsDir].filter(Boolean);
  const reportsRoot = reportsDir ? path.resolve(reportsDir) : null;
  const assetsRoot = runAssetsDir ? path.resolve(runAssetsDir) : null;

  try {
    if (configured && !hasGlob(raw)) {
      const candidateAbs = isAbsoluteLike(raw)
        ? path.resolve(raw)
        : path.resolve(projectRoot, raw.replace(/\\/g, '/'));

      if (!isInside(projectRoot, candidateAbs)) {
        return diagnostic('outside-root', { source, sourcePattern });
      }

      let lstat;
      try {
        lstat = fs.lstatSync(candidateAbs);
      } catch {
        return diagnostic('not-found', { source, sourcePattern });
      }

      let targetReal;
      try {
        targetReal = realpath(candidateAbs);
      } catch {
        return diagnostic('unreadable', { source, sourcePattern });
      }
      if (!isInside(projectRoot, targetReal)) {
        return diagnostic('outside-root', { source, sourcePattern });
      }

      const stat = fs.statSync(targetReal);
      if (stat.isDirectory()) {
        if (reportsRoot && (targetReal === reportsRoot || isInside(reportsRoot, targetReal))) {
          // La carpeta de reportes JSON también puede contener assets; no se
          // excluye la carpeta explícita, sólo los assets propios de la corrida.
        }
        const scanned = scanCandidates(projectRoot, targetReal, { excludeAbs });
        const best = newestCandidate(scanned.map((file) => publicCandidate(projectRoot, file)));
        if (!best) return diagnostic('not-found', { source, sourcePattern });
        return { ...best, source, sourcePattern, origin: 'playwright' };
      }

      if (!stat.isFile()) return diagnostic('not-markdown', { source, sourcePattern });
      if (!isMarkdown(targetReal) || !isMarkdown(candidateAbs)) {
        return diagnostic('not-markdown', { source, sourcePattern });
      }
      if (stat.size > MARKDOWN_REPORT_MAX_BYTES) {
        return diagnostic('too-large', { source, sourcePattern });
      }
      return {
        ...candidateFromFile(projectRoot, targetReal, stat),
        source,
        sourcePattern,
        origin: 'playwright',
      };
    }

    // Glob explícito o autodetección.
    const patternsAbs = configured
      ? [isAbsoluteLike(raw)
        ? path.resolve(raw).replace(/\\/g, '/')
        : path.resolve(projectRoot, raw.replace(/\\/g, '/')).replace(/\\/g, '/')]
      : DEFAULT_TEST_REPORT_PATTERNS.map((pattern) =>
        path.resolve(projectRoot, pattern).replace(/\\/g, '/'));

    const regexes = patternsAbs.map((pattern) => globToRegExp(normalizePatternForMatch(pattern)));

    let baseAbs = projectRoot;
    if (configured) {
      const base = staticBase(patternsAbs[0]);
      if (!base) return diagnostic('invalid-path', { source, sourcePattern });
      if (!isInside(projectRoot, base)) {
        return diagnostic('outside-root', { source, sourcePattern });
      }
      baseAbs = base;
    }

    let scanned;
    if (baseAbs === projectRoot) {
      scanned = scanCandidates(projectRoot, projectRoot, { excludeAbs });
    } else {
      scanned = scanCandidates(projectRoot, baseAbs, { excludeAbs });
    }

    let matches = scanned.filter((file) => matchesAnyPattern(projectRoot, file, regexes));
    matches = matches.map((file) => publicCandidate(projectRoot, file));

    if (!configured && Number.isFinite(startedAt)) {
      const threshold = Number(startedAt) - GENERATED_TOLERANCE_MS;
      const generated = matches.filter((file) => (file.mtimeMs || 0) >= threshold);
      matches = generated;
    }

    const best = newestCandidate(matches);
    if (!best) return diagnostic('not-found', { source, sourcePattern });
    return { ...best, source, sourcePattern, origin: 'playwright' };
  } catch {
    return diagnostic('scan-error', { source, sourcePattern });
  }
}

/** Sanea el nombre destino conservando la extensión `.md`. */
function safeMarkdownName(originalName) {
  let base = String(originalName || '')
    .replace(/\0/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || '';
  base = base.replace(/\.\./g, '').trim();
  base = base.replace(/\.md$/i, '');
  base = base
    .replace(/[^A-Za-z0-9._ -]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!base) base = 'test-report';
  return `${base}.md`;
}

function hashFile(filePath) {
  try {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/**
 * Copia el `.md` encontrado a `<runAssetsDir>/markdown/` sin sobrescribir y
 * devuelve la metadata canónica. No modifica el archivo origen.
 */
function attachMarkdownTestReport(report, options = {}) {
  const source = options.source;
  const runAssetsDir = options.runAssetsDir;
  if (!source || !source.sourcePath) return diagnostic('not-found');
  if (!runAssetsDir) return diagnostic('not-configured');
  if (!isMarkdown(source.sourcePath)) return diagnostic('not-markdown');

  let stat;
  try {
    stat = fs.statSync(source.sourcePath);
  } catch {
    return diagnostic('read-error', { source: source.source });
  }
  if (!stat.isFile()) return diagnostic('not-markdown');
  if (stat.size > MARKDOWN_REPORT_MAX_BYTES) return diagnostic('too-large');

  let markdownDir = path.join(runAssetsDir, 'markdown');
  try {
    fs.mkdirSync(markdownDir, { recursive: true });
    markdownDir = realpath(markdownDir);
    if (!isInside(runAssetsDir, markdownDir)) return diagnostic('outside-root');
  } catch {
    return diagnostic('copy-error');
  }

  const originalName = path.basename(source.sourcePath);
  const safeName = safeMarkdownName(originalName);
  const stem = safeName.replace(/\.md$/i, '');
  let finalName = safeName;
  let destPath = path.join(markdownDir, finalName);
  let created = false;

  for (let counter = 0; counter < 1000; counter += 1) {
    const candidateName = counter === 0 ? safeName : `${stem}-${counter}.md`;
    const candidatePath = path.join(markdownDir, candidateName);
    if (!isInside(markdownDir, candidatePath)) return diagnostic('outside-root');
    try {
      fs.copyFileSync(source.sourcePath, candidatePath, fs.constants.COPYFILE_EXCL);
      finalName = candidateName;
      destPath = candidatePath;
      created = true;
      break;
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      return diagnostic('copy-error');
    }
  }
  if (!created) return diagnostic('copy-error');

  const attachment = {
    name: finalName,
    assetPath: `markdown/${finalName}`,
    path: `markdown/${finalName}`,
    mtime: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    source: source.source,
    originalName,
    contentType: 'text/markdown; charset=utf-8',
    origin: 'playwright',
    sourcePattern: source.sourcePattern,
    relativeSourcePath: source.relativeSourcePath,
    createdAt: new Date().toISOString(),
    extension: '.md',
    encoding: 'utf-8',
    sha256: hashFile(destPath),
  };

  if (report && typeof report === 'object') {
    applyMarkdownReportMetadata(report, attachment);
  }
  return { ok: true, status: 'attached', error: null, attachment };
}

function applyMarkdownReportMetadata(report, attachment) {
  if (!report || !attachment) return report;
  report.markdownReport = attachment;
  report.markdownReportPath = attachment.assetPath;
  report.markdownReportName = attachment.name;
  report.markdownReportSize = attachment.size;
  report.markdownReportMtime = attachment.mtime;
  report.markdownReportSource = attachment.source;
  report.markdownReportStatus = 'attached';
  report.markdownReportError = null;
  report.markdownReportDiagnostic = null;
  if (!report.summary || typeof report.summary !== 'object') report.summary = {};
  report.summary.markdownReport = attachment;
  report.summary.markdownReportPath = attachment.assetPath;
  report.summary.markdownReportName = attachment.name;
  report.summary.markdownReportSize = attachment.size;
  report.summary.markdownReportMtime = attachment.mtime;
  report.summary.markdownReportSource = attachment.source;
  return report;
}

function applyMarkdownReportDiagnostic(report, diag) {
  if (!report) return report;
  const info = diag || diagnostic('unknown');
  report.markdownReport = null;
  report.markdownReportStatus = info.status || info.error || 'unknown';
  report.markdownReportError = info.error || info.status || 'unknown';
  report.markdownReportDiagnostic = {
    status: info.status || info.error || 'unknown',
    error: info.error || info.status || 'unknown',
    message: info.message || defaultMessage(info.error),
    source: info.source || 'autodetected',
    sourcePattern: info.sourcePattern || '',
    checkedAt: info.checkedAt || new Date().toISOString(),
  };
  if (report.summary && typeof report.summary === 'object') {
    report.summary.markdownReport = null;
    report.summary.markdownReportPath = null;
  }
  return report;
}

module.exports = {
  MARKDOWN_REPORT_MAX_BYTES,
  MARKDOWN_REPORT_SCAN_MAX_FILES,
  MARKDOWN_REPORT_SCAN_MAX_DEPTH,
  DEFAULT_TEST_REPORT_PATTERNS,
  EXCLUDED_REPORT_DIRS,
  GENERATED_TOLERANCE_MS,
  globToRegExp,
  hasGlob,
  safeMarkdownName,
  findMarkdownTestReport,
  attachMarkdownTestReport,
  applyMarkdownReportMetadata,
  applyMarkdownReportDiagnostic,
  diagnostic,
};
