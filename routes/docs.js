const express = require('express');
const fs = require('fs');
const router = express.Router();
const {
  MARKDOWN_MAX_BYTES,
  MARKDOWN_SCAN_MAX_FILES,
  MARKDOWN_SCAN_MAX_DEPTH,
  resolveDocsRoot,
  scanMarkdownRoot,
  readMarkdownFile,
  statusInfo,
} = require('../services/markdownDocs');

function readConfig(req) {
  try {
    return JSON.parse(fs.readFileSync(req.profile.config, 'utf-8')) || {};
  } catch {
    return {};
  }
}

function basePayload(rootInfo) {
  const projectRoot = rootInfo.projectRoot || null;
  return {
    source: rootInfo.source || 'autodetected',
    rootSource: rootInfo.source || 'autodetected',
    configured: !!rootInfo.configured,
    docsPath: typeof rootInfo.docsPath === 'string' ? rootInfo.docsPath : '',
    docsRoot: rootInfo.root || null,
    root: rootInfo.root || null,
    rootRelative: rootInfo.rootRelative || '',
    projectPathStatus: projectRoot ? 'ok' : rootInfo.status || 'project-missing',
    exists: !!rootInfo.exists,
    readable: !!rootInfo.readable,
    isDirectory: !!rootInfo.isDirectory,
    markdownCount: 0,
    files: [],
    status: rootInfo.status || 'ok',
    error: rootInfo.error || null,
    message: rootInfo.message || '',
    checkedAt: rootInfo.checkedAt || new Date().toISOString(),
    limits: {
      maxBytes: MARKDOWN_MAX_BYTES,
      maxFiles: MARKDOWN_SCAN_MAX_FILES,
      maxDepth: MARKDOWN_SCAN_MAX_DEPTH,
    },
  };
}

function emptyDocsResponse(rootInfo) {
  const payload = basePayload(rootInfo);
  if (!rootInfo.error) {
    payload.status = rootInfo.status || 'ok';
    payload.error = rootInfo.error || null;
    payload.message = rootInfo.message || '';
  }
  return payload;
}

function scanResponse(rootInfo) {
  const payload = basePayload(rootInfo);
  if (rootInfo.error || !rootInfo.root) return payload;

  try {
    const scanned = scanMarkdownRoot(rootInfo.root, {
      origin: 'docs',
      maxFiles: MARKDOWN_SCAN_MAX_FILES,
      maxDepth: MARKDOWN_SCAN_MAX_DEPTH,
      excludeDirs: [],
    });
    payload.files = scanned.files;
    payload.markdownCount = scanned.files.length;
    payload.truncated = scanned.truncated;
    payload.warnings = scanned.warnings;
    if (scanned.unreadable) {
      payload.status = 'docs-root-unreadable';
      payload.error = 'docs-root-unreadable';
      payload.message = statusInfo('docs-root-unreadable').message;
      payload.readable = false;
    }
  } catch {
    payload.status = 'scan-error';
    payload.error = 'scan-error';
    payload.message = statusInfo('scan-error').message;
  }
  return payload;
}

function buildRoot(req, docsPathOverride) {
  const config = readConfig(req);
  const docsPath = docsPathOverride === undefined
    ? (typeof config.docsPath === 'string' ? config.docsPath : '')
    : (typeof docsPathOverride === 'string' ? docsPathOverride : '');
  return resolveDocsRoot({
    projectPath: config.projectPath || '',
    docsPath,
  });
}

// GET /api/tests/docs
router.get('/', (req, res) => {
  try {
    const rootInfo = buildRoot(req, undefined);
    res.json(scanResponse(rootInfo));
  } catch (e) {
    res.status(500).json({
      status: 'scan-error',
      error: 'scan-error',
      message: statusInfo('scan-error').message,
      docsPath: '',
      source: 'autodetected',
      root: null,
      rootRelative: '',
      files: [],
      markdownCount: 0,
      exists: false,
      readable: false,
    });
  }
});

// GET /api/tests/docs/scan  (conveniencia; valida la ruta guardada)
router.get('/scan', (req, res) => {
  try {
    const rootInfo = buildRoot(req, undefined);
    res.json(scanResponse(rootInfo));
  } catch (e) {
    res.status(500).json({
      status: 'scan-error',
      error: 'scan-error',
      message: statusInfo('scan-error').message,
      docsPath: '',
      source: 'autodetected',
      root: null,
      rootRelative: '',
      files: [],
      markdownCount: 0,
      exists: false,
      readable: false,
    });
  }
});

// POST /api/tests/docs/scan  { docsPath?: string }
// El override sólo aplica al escaneo: nunca se persiste y nunca se acepta
// `projectPath` desde el cliente.
router.post('/scan', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const override = typeof body.docsPath === 'string' ? body.docsPath : undefined;
    const rootInfo = buildRoot(req, override);
    res.json(scanResponse(rootInfo));
  } catch (e) {
    res.status(500).json({
      status: 'scan-error',
      error: 'scan-error',
      message: statusInfo('scan-error').message,
      docsPath: '',
      source: 'autodetected',
      root: null,
      rootRelative: '',
      files: [],
      markdownCount: 0,
      exists: false,
      readable: false,
    });
  }
});

// GET /api/tests/docs/content?name=<ruta-relativa>
router.get('/content', (req, res) => {
  try {
    const name = typeof req.query.name === 'string'
      ? req.query.name
      : (typeof req.query.path === 'string' ? req.query.path : '');
    if (!name) {
      return res.status(400).json({
        error: 'invalid-path',
        status: 'invalid-path',
        message: 'Parámetro name requerido.',
      });
    }

    const rootInfo = buildRoot(req, undefined);
    if (rootInfo.error) {
      const info = statusInfo(rootInfo.error);
      return res.status(info.httpStatus).json({
        error: rootInfo.error,
        status: rootInfo.error,
        message: info.message,
        docsPath: rootInfo.docsPath || '',
        source: rootInfo.source || 'autodetected',
      });
    }

    const result = readMarkdownFile(rootInfo.root, name, {
      maxBytes: MARKDOWN_MAX_BYTES,
      origin: 'docs',
      rootSource: rootInfo.source,
      docsPath: rootInfo.docsPath || '',
    });

    if (!result.ok) {
      const info = statusInfo(result.error);
      return res.status(info.httpStatus).json({
        error: result.error,
        status: result.error,
        message: info.message,
        docsPath: rootInfo.docsPath || '',
        source: rootInfo.source || 'autodetected',
        relativePath: name,
      });
    }

    res.json({
      content: result.content,
      name: result.name,
      path: result.path,
      relativePath: result.relativePath,
      size: result.size,
      mtime: result.mtime,
      mtimeMs: result.mtimeMs,
      extension: result.extension,
      encoding: result.encoding,
      source: result.source,
      rootSource: result.rootSource,
      origin: result.origin,
      docsPath: result.docsPath,
      docsRoot: rootInfo.root,
      rootRelative: rootInfo.rootRelative,
      status: 'ok',
    });
  } catch (e) {
    res.status(500).json({
      error: 'read-error',
      status: 'read-error',
      message: statusInfo('read-error').message,
    });
  }
});

module.exports = router;
