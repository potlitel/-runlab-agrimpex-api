// Descubrimiento y lectura segura de documentación Markdown por perfil.
//
// Reglas de seguridad:
// - Cualquier raíz debe estar contenida en `projectPath` (realpath + path.sep).
// - Sólo se listan/leen archivos `.md` regulares.
// - Se rechazan rutas absolutas, `..`, NUL, unidades Windows/UNC y symlinks
//   que resuelven fuera de la raíz permitida.
// - Los errores nunca revelan rutas reales fuera de `projectPath`.

const fs = require('fs');
const path = require('path');

const MARKDOWN_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB por documento
const MARKDOWN_SCAN_MAX_FILES = 500;
const MARKDOWN_SCAN_MAX_DEPTH = 12;
const MARKDOWN_EXT = '.md';

const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'openspec',
]);

const STATUS = {
  'project-not-configured': {
    httpStatus: 400,
    message: 'El perfil no tiene un proyecto configurado.',
  },
  'project-missing': {
    httpStatus: 404,
    message: 'La carpeta del proyecto no existe.',
  },
  'docs-root-missing': {
    httpStatus: 404,
    message: 'La carpeta de documentación no existe.',
  },
  'docs-root-not-directory': {
    httpStatus: 400,
    message: 'La ruta de documentación no es una carpeta.',
  },
  'docs-root-unreadable': {
    httpStatus: 403,
    message: 'La carpeta de documentación no se puede leer.',
  },
  'docs-root-outside-project': {
    httpStatus: 403,
    message: 'La ruta de documentación queda fuera del proyecto.',
  },
  'invalid-path': {
    httpStatus: 400,
    message: 'La ruta indicada no es válida.',
  },
  'not-markdown': {
    httpStatus: 400,
    message: 'Sólo se permiten archivos Markdown (.md).',
  },
  'file-not-found': {
    httpStatus: 404,
    message: 'El documento no existe.',
  },
  'file-outside-root': {
    httpStatus: 403,
    message: 'El documento queda fuera de la raíz permitida.',
  },
  'file-too-large': {
    httpStatus: 413,
    message: 'El documento supera el tamaño máximo permitido.',
  },
  'read-error': {
    httpStatus: 500,
    message: 'No se pudo leer el documento.',
  },
  'scan-error': {
    httpStatus: 500,
    message: 'No se pudo escanear la documentación.',
  },
  ok: {
    httpStatus: 200,
    message: 'OK',
  },
};

function statusInfo(code) {
  return STATUS[code] || { httpStatus: 500, message: 'Error inesperado.' };
}

function scanStatus(code) {
  const info = statusInfo(code);
  return { status: code || 'ok', error: code && code !== 'ok' ? code : null, ...info };
}

function isInside(root, target) {
  if (!root || !target) return false;
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function realpath(target) {
  return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

function toPosixRelative(root, target) {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join('/');
}

function isMarkdown(name) {
  return String(name || '').toLowerCase().endsWith(MARKDOWN_EXT);
}

function hasTraversal(value) {
  if (typeof value !== 'string') return false;
  if (value.includes('\0')) return true;
  const normalized = value.replace(/\\/g, '/');
  return normalized.split('/').some((part) => part === '..');
}

function isAbsoluteLike(value) {
  if (typeof value !== 'string') return true;
  return path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[\\/]/.test(value);
}

/**
 * Resuelve una ruta relativa dentro de `rootReal` sin tocar el disco.
 * Devuelve `{ ok:true, path }` o `{ ok:false, error }`.
 */
function safeResolveInside(rootReal, relative) {
  if (typeof relative !== 'string' || !relative.trim()) {
    return { ok: false, error: 'invalid-path' };
  }
  if (relative.includes('\0')) return { ok: false, error: 'invalid-path' };
  if (hasTraversal(relative)) return { ok: false, error: 'invalid-path' };
  if (isAbsoluteLike(relative)) return { ok: false, error: 'invalid-path' };
  const normalized = relative.replace(/\\/g, '/');
  if (normalized === '.' || normalized === './') return { ok: false, error: 'invalid-path' };
  const candidate = path.resolve(rootReal, normalized);
  if (!isInside(rootReal, candidate)) return { ok: false, error: 'file-outside-root' };
  return { ok: true, path: candidate };
}

function safeStat(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function safeLstat(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function resolveConfiguredCandidate(projectRoot, docsPath) {
  const raw = typeof docsPath === 'string' ? docsPath.trim() : '';
  if (raw.includes('\0') || hasTraversal(raw)) {
    return { ok: false, error: 'invalid-path', configured: raw !== '' };
  }
  const configured = raw !== '';
  const candidate = configured ? raw : 'docs';
  const lexical = path.isAbsolute(candidate) || path.win32.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(projectRoot, candidate.replace(/\\/g, '/'));
  return { ok: true, configured, raw, candidate, lexical };
}

/**
 * Valida `projectPath` y resuelve la raíz de documentación.
 * No crea carpetas ni lee archivos `.md`; sólo valida la raíz.
 */
function resolveDocsRoot({ projectPath, docsPath } = {}) {
  const rawProject = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!rawProject) {
    return {
      ...scanStatus('project-not-configured'),
      projectPath: '',
      projectRoot: null,
      configured: !!docsPath,
      docsPath: typeof docsPath === 'string' ? docsPath : '',
      source: 'autodetected',
      root: null,
      rootRelative: '',
      exists: false,
      readable: false,
      isDirectory: false,
      markdownCount: 0,
      files: [],
      checkedAt: new Date().toISOString(),
    };
  }

  const projectLexical = path.resolve(rawProject);
  let projectRoot;
  try {
    const stat = fs.statSync(projectLexical);
    if (!stat.isDirectory()) {
      return rootError('project-missing', projectLexical, docsPath);
    }
    projectRoot = realpath(projectLexical);
  } catch {
    return rootError('project-missing', projectLexical, docsPath);
  }

  const candidate = resolveConfiguredCandidate(projectRoot, docsPath);
  if (!candidate.ok) {
    return rootError(candidate.error, projectRoot, docsPath, projectRoot);
  }
  const { configured, raw, lexical } = candidate;

  if (!isInside(projectRoot, lexical)) {
    return rootError('docs-root-outside-project', projectRoot, docsPath, projectRoot);
  }

  const lstat = safeLstat(lexical);
  if (!lstat) {
    return {
      ...scanStatus('docs-root-missing'),
      projectPath: projectLexical,
      projectRoot,
      configured,
      docsPath: raw,
      source: configured ? 'configured' : 'autodetected',
      root: lexical,
      rootRelative: toPosixRelative(projectRoot, lexical),
      exists: false,
      readable: false,
      isDirectory: false,
      markdownCount: 0,
      files: [],
      checkedAt: new Date().toISOString(),
    };
  }

  let rootReal;
  try {
    rootReal = realpath(lexical);
  } catch {
    return rootError('docs-root-unreadable', projectRoot, docsPath, projectRoot);
  }
  if (!isInside(projectRoot, rootReal)) {
    return rootError('docs-root-outside-project', projectRoot, docsPath, projectRoot);
  }

  let stat;
  try {
    stat = fs.statSync(rootReal);
  } catch {
    return rootError('docs-root-unreadable', projectRoot, docsPath, projectRoot);
  }
  if (!stat.isDirectory()) {
    return {
      ...rootError('docs-root-not-directory', projectRoot, docsPath, projectRoot),
      root: rootReal,
      rootRelative: toPosixRelative(projectRoot, rootReal),
      exists: true,
      isDirectory: false,
    };
  }

  let readable = true;
  try {
    fs.accessSync(rootReal, fs.constants.R_OK | fs.constants.X_OK);
    fs.readdirSync(rootReal);
  } catch {
    readable = false;
  }
  if (!readable) {
    return {
      ...rootError('docs-root-unreadable', projectRoot, docsPath, projectRoot),
      root: rootReal,
      rootRelative: toPosixRelative(projectRoot, rootReal),
      exists: true,
      isDirectory: true,
    };
  }

  return {
    ...scanStatus('ok'),
    projectPath: projectLexical,
    projectRoot,
    configured,
    docsPath: raw,
    source: configured ? 'configured' : 'autodetected',
    origin: 'docs',
    root: rootReal,
    rootRelative: toPosixRelative(projectRoot, rootReal),
    exists: true,
    readable: true,
    isDirectory: true,
    markdownCount: 0,
    files: [],
    checkedAt: new Date().toISOString(),
  };
}

function rootError(code, projectRoot, docsPath, safeRoot) {
  const info = statusInfo(code);
  return {
    ...scanStatus(code),
    projectPath: projectRoot || '',
    projectRoot: projectRoot && fs.existsSync(projectRoot) ? projectRoot : null,
    configured: typeof docsPath === 'string' && docsPath.trim() !== '',
    docsPath: typeof docsPath === 'string' ? docsPath : '',
    source: typeof docsPath === 'string' && docsPath.trim() !== '' ? 'configured' : 'autodetected',
    origin: 'docs',
    root: safeRoot || null,
    rootRelative: safeRoot && projectRoot ? toPosixRelative(projectRoot, safeRoot) : '',
    exists: false,
    readable: false,
    isDirectory: false,
    markdownCount: 0,
    files: [],
    status: code,
    error: code,
    message: info.message,
    checkedAt: new Date().toISOString(),
  };
}

function fileMetadata(rootReal, relPath, realFilePath, stat, origin = 'docs') {
  const posix = relPath.split(path.sep).join('/');
  return {
    name: path.basename(realFilePath),
    path: posix,
    relativePath: posix,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    extension: path.extname(realFilePath),
    origin,
    realpath: realFilePath,
  };
}

/**
 * Recorre recursivamente `rootReal` listando archivos `.md`.
 * No sigue symlinks de carpeta y omite archivos symlink que escapan.
 */
function scanMarkdownRoot(rootReal, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : MARKDOWN_SCAN_MAX_FILES;
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : MARKDOWN_SCAN_MAX_DEPTH;
  const origin = options.origin || 'docs';
  const excludes = new Set(
    Array.isArray(options.excludeDirs)
      ? options.excludeDirs.filter(Boolean).map((d) => path.resolve(d))
      : []
  );
  const files = [];
  const warnings = [];
  let truncated = false;
  let unreadable = false;

  function shouldSkipDir(abs, name) {
    if (EXCLUDED_DIRS.has(name)) return true;
    for (const excluded of excludes) {
      if (abs === excluded || isInside(excluded, abs)) return true;
    }
    return false;
  }

  function walk(dirAbs, depth) {
    if (depth > maxDepth) {
      truncated = true;
      warnings.push(`Profundidad máxima alcanzada en ${toPosixRelative(rootReal, dirAbs) || '.'}.`);
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      unreadable = true;
      warnings.push(`No se pudo leer ${toPosixRelative(rootReal, dirAbs) || '.'}.`);
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        warnings.push('Se alcanzó el máximo de archivos a listar.');
        return;
      }
      const abs = path.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = realpath(abs);
        } catch {
          warnings.push(`Symlink ilegible omitido: ${toPosixRelative(rootReal, abs)}.`);
          continue;
        }
        if (!isInside(rootReal, target)) {
          warnings.push(`Symlink fuera de la raíz omitido: ${toPosixRelative(rootReal, abs)}.`);
          continue;
        }
        const stat = safeStat(target);
        if (!stat) continue;
        if (stat.isDirectory()) {
          // No seguir directorios symlink para evitar ciclos.
          continue;
        }
        if (!stat.isFile() || !isMarkdown(entry.name) || !isMarkdown(target)) continue;
        files.push(fileMetadata(rootReal, path.relative(rootReal, abs), target, stat, origin));
        continue;
      }
      if (entry.isDirectory()) {
        if (shouldSkipDir(path.resolve(abs), entry.name)) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile() || !isMarkdown(entry.name)) continue;
      const stat = safeStat(abs);
      if (!stat || !stat.isFile()) continue;
      files.push(fileMetadata(rootReal, path.relative(rootReal, abs), abs, stat, origin));
      if (files.length >= maxFiles) {
        truncated = true;
        warnings.push('Se alcanzó el máximo de archivos a listar.');
        return;
      }
    }
  }

  walk(rootReal, 0);
  files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));

  return { files, warnings, truncated, unreadable };
}

/**
 * Lee un `.md` relativo a `rootReal` aplicando todas las comprobaciones.
 * Devuelve `{ ok:true, ...metadata, content }` o `{ ok:false, error, status }`.
 */
function readMarkdownFile(rootReal, relativeName, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) ? options.maxBytes : MARKDOWN_MAX_BYTES;
  const origin = options.origin || 'docs';
  const rootSource = options.rootSource || 'configured';
  const docsPath = typeof options.docsPath === 'string' ? options.docsPath : '';

  if (!rootReal) {
    return { ok: false, ...scanStatus('docs-root-missing') };
  }

  const resolved = safeResolveInside(rootReal, relativeName);
  if (!resolved.ok) {
    return { ok: false, ...scanStatus(resolved.error) };
  }
  if (!isMarkdown(relativeName)) {
    return { ok: false, ...scanStatus('not-markdown') };
  }
  const lexical = resolved.path;

  let lstat;
  try {
    lstat = fs.lstatSync(lexical);
  } catch {
    return { ok: false, ...scanStatus('file-not-found') };
  }

  let realFile = lexical;
  if (lstat.isSymbolicLink()) {
    try {
      realFile = realpath(lexical);
    } catch {
      return { ok: false, ...scanStatus('file-not-found') };
    }
  }

  if (!isInside(rootReal, realFile)) {
    return { ok: false, ...scanStatus('file-outside-root') };
  }
  if (!isMarkdown(realFile)) {
    return { ok: false, ...scanStatus('not-markdown') };
  }

  let stat;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return { ok: false, ...scanStatus('file-not-found') };
  }
  if (!stat.isFile()) {
    return { ok: false, ...scanStatus('not-markdown') };
  }
  if (stat.size > maxBytes) {
    return { ok: false, ...scanStatus('file-too-large') };
  }

  let content;
  try {
    content = fs.readFileSync(realFile, 'utf-8');
  } catch {
    return { ok: false, ...scanStatus('read-error') };
  }

  const relativePath = toPosixRelative(rootReal, lexical);
  return {
    ok: true,
    ...scanStatus('ok'),
    content,
    name: path.basename(lexical),
    path: relativePath,
    relativePath,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    extension: path.extname(lexical),
    origin,
    source: rootSource,
    rootSource,
    docsPath,
    encoding: 'utf-8',
    realpath: realFile,
  };
}

module.exports = {
  MARKDOWN_MAX_BYTES,
  MARKDOWN_SCAN_MAX_FILES,
  MARKDOWN_SCAN_MAX_DEPTH,
  MARKDOWN_EXT,
  EXCLUDED_DIRS,
  STATUS,
  statusInfo,
  scanStatus,
  isInside,
  realpath,
  safeResolveInside,
  hasTraversal,
  isMarkdown,
  isAbsoluteLike,
  toPosixRelative,
  resolveDocsRoot,
  scanMarkdownRoot,
  readMarkdownFile,
};
