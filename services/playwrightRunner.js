const { spawn } = require('child_process');
const dns = require('dns');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const runtime = require('./runtimeRegistry');
const markdownTestReports = require('./markdownTestReports');
const { readEnv } = require('./envManager');

const DEFAULT_REPORTS_DIR = path.join(__dirname, '..', 'reports');

// Los bytes de un adjunto solo en memoria viajan fuera del JSON serializado:
// el símbolo evita que el reporte written a disco incluya bases64 gigantes.
const ATTACHMENT_BYTES = Symbol('attachmentBytes');

// Manifiesto que acompaña a las imágenes publicadas en la galería de evidencias.
const EVIDENCE_MANIFEST = '.runlab-evidence.json';

// Valores por defecto documentados, compartidos con el helper del kit.
const EVIDENCE_ENV_DEFAULTS = {
  RUNLAB_SCREENSHOT_FORMAT: 'png',
  RUNLAB_SCREENSHOT_QUALITY: '90',
  RUNLAB_SCREENSHOT_SCALE: 'css',
  RUNLAB_SCREENSHOT_TIMEOUT: '30000',
};

// Estado por perfil
const state = new Map(); // profileId -> { running, currentProc, aborted }

function _state(profileId) {
  if (!state.has(profileId)) state.set(profileId, { running: false, currentProc: null, aborted: false });
  return state.get(profileId);
}

function isRunning(profileId) {
  const s = state.get(profileId);
  return !!(s && s.running);
}

function abortExecution(profileId) {
  const s = state.get(profileId);
  if (!s) return;
  s.aborted = true;
  if (s.currentProc) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(s.currentProc.pid), '/f', '/t'], { shell: true });
      } else {
        // El proceso se lanza en su propio grupo (detached); matar el grupo
        // asegura terminar también a los workers hijos de Playwright.
        try {
          process.kill(-s.currentProc.pid, 'SIGTERM');
        } catch {
          s.currentProc.kill('SIGTERM');
        }
      }
    } catch {
      // ya terminó
    }
  }
}

function emit(io, profileId, event, payload) {
  if (io) io.to(`profile:${profileId}`).emit(event, { ...payload, profileId });
}

function resolveCmd(playwrightCmd = 'npx playwright') {
  const parts = String(playwrightCmd || 'npx playwright').trim().split(/\s+/);
  return { cmd: parts[0], baseArgs: parts.slice(1) };
}

function safeMkdir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function copyDirSync(src, dst) {
  if (!fs.existsSync(src)) return false;
  const stat = fs.statSync(src);
  if (!stat.isDirectory()) return false;
  safeMkdir(dst);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else if (entry.isFile()) {
      try { fs.copyFileSync(s, d); } catch {}
    }
  }
  return true;
}

function normalizeStatus(pwStatus) {
  if (pwStatus === 'expected' || pwStatus === 'passed') return 'passed';
  if (pwStatus === 'skipped') return 'skipped';
  if (pwStatus === 'flaky') return 'failed';
  if (pwStatus === 'unexpected' || pwStatus === 'failed' || pwStatus === 'timedOut' || pwStatus === 'interrupted') return 'failed';
  return 'error';
}

function pickError(result) {
  const errs = [];
  if (result.error && result.error.message) errs.push(String(result.error.message));
  if (Array.isArray(result.errors)) {
    for (const e of result.errors) if (e && e.message) errs.push(String(e.message));
  }
  return errs.join('\n').trim();
}

function collectAttachments(result) {
  const out = [];
  const push = (a) => {
    if (!a) return;
    const normalized = {
      name: a.name || '',
      contentType: a.contentType || '',
      path: a.path || ''
    };
    // El reporter JSON expone `body` (base64 o array de bytes) cuando el
    // adjunto no tiene archivo. Lo conservamos en memoria para persistirlo.
    if (!normalized.path && a.body) normalized[ATTACHMENT_BYTES] = a.body;
    out.push(normalized);
  };
  if (Array.isArray(result.attachments)) result.attachments.forEach(push);
  // algunos reporters ponen screenshots/traces en otros campos; normalizamos paths conocidos
  return out.filter(a => a.path || a.name || a[ATTACHMENT_BYTES]);
}

function flattenJsonReport(json, projectPath) {
  const tests = [];
  const base = projectPath ? path.resolve(projectPath) : '';
  const rootDir = json && json.config && json.config.rootDir ? path.resolve(json.config.rootDir) : '';

  function relFile(filePath) {
    if (!filePath) return '';
    let abs;
    if (path.isAbsolute(filePath)) {
      abs = filePath;
    } else {
      const fromProject = base ? path.resolve(base, filePath) : path.resolve(filePath);
      const fromRoot = rootDir ? path.resolve(rootDir, filePath) : null;
      if (fromRoot && fs.existsSync(fromRoot)) abs = fromRoot;
      else if (fs.existsSync(fromProject)) abs = fromProject;
      else if (fromRoot && base && (fromRoot === base || fromRoot.startsWith(base + path.sep))) abs = fromRoot;
      else abs = fromProject;
    }
    if (base && (abs === base || abs.startsWith(base + path.sep))) {
      return path.relative(base, abs).replace(/\\/g, '/');
    }
    return String(filePath).replace(/\\/g, '/');
  }

  function visitSuite(suite, ancestors, inheritedFile) {
    if (!suite) return;
    const rawFile = suite.file ? String(suite.file).replace(/\\/g, '/') : '';
    const suiteFile = relFile(suite.file || inheritedFile);
    const title = suite.title ? String(suite.title).trim() : '';
    const fileBase = suiteFile ? path.posix.basename(suiteFile) : '';
    const rawBase = rawFile ? path.posix.basename(rawFile) : '';
    const normTitle = title.replace(/\\/g, '/');
    const isFileSuite = !!(title && suiteFile && (
      title === suiteFile ||
      normTitle === suiteFile ||
      title === rawFile ||
      normTitle === rawFile ||
      title === fileBase ||
      title === rawBase ||
      (rawFile && (rawFile.endsWith('/' + normTitle) || normTitle.endsWith('/' + rawFile))) ||
      (suiteFile && (suiteFile.endsWith('/' + normTitle) || normTitle.endsWith('/' + suiteFile)))
    ));
    const nextAncestors = (title && !isFileSuite) ? ancestors.concat([title]) : ancestors;
    for (const spec of (suite.specs || [])) {
      const file = relFile(spec.file || (spec.location && spec.location.file) || suiteFile);
      const specTitle = String(spec.title || '').trim();
      const fullTitle = nextAncestors.concat([specTitle]).join(' › ');
      const id = file && specTitle ? `${file}::${fullTitle}` : (specTitle || file);
      const pwTests = Array.isArray(spec.tests) ? spec.tests : [];
      if (!pwTests.length) {
        tests.push({ id, status: 'skipped', duration: 0, output: '', errorMsg: '', attachments: [] });
        continue;
      }
      for (const t of pwTests) {
        const results = Array.isArray(t.results) ? t.results : [];
        const last = results[results.length - 1] || {};
        const status = normalizeStatus(t.status || t.expectedStatus || last.status);
        const duration = (last.duration || 0) / 1000;
        const errorMsg = pickError(last) + (t.status === 'flaky' ? '\n[flaky]' : '');
        const attachments = collectAttachments(last);
        const expectedScreenshots = (Array.isArray(t.annotations) ? t.annotations : [])
          .filter(a => a && a.type === 'expected-screenshot' && a.description)
          .map(a => String(a.description).trim())
          .filter(Boolean);
        const projectName = t.projectName || t.projectId || '';
        const testId = projectName ? `${id} [${projectName}]` : id;
        let output = '';
        if (Array.isArray(last.stdout)) output += last.stdout.map(x => (typeof x === 'string' ? x : (x.text || ''))).join('');
        if (Array.isArray(last.stderr)) output += last.stderr.map(x => (typeof x === 'string' ? x : (x.text || ''))).join('');
        tests.push({ id: testId, status, duration, output, errorMsg: errorMsg.trim(), attachments, expectedScreenshots, project: projectName });
      }
    }
    for (const child of (suite.suites || [])) visitSuite(child, nextAncestors, suiteFile);
  }

  for (const s of ((json && json.suites) || [])) visitSuite(s, [], '');
  return tests;
}

const PLAYWRIGHT_CONFIG_FILES = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.cts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

function findPlaywrightConfig(projectPath) {
  if (!projectPath) return null;
  for (const name of PLAYWRIGHT_CONFIG_FILES) {
    const full = path.join(projectPath, name);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {}
  }
  return null;
}

/** Traduce el perfil de evidencia a variables de entorno del kit de Playwright. */
function buildEvidenceEnv(evidence) {
  const env = {};
  if (!evidence || typeof evidence !== 'object') return env;

  const format = String(evidence.imageFormat || '').toLowerCase();
  if (['png', 'jpeg', 'jpg'].includes(format)) {
    env.RUNLAB_SCREENSHOT_FORMAT = format === 'jpg' ? 'jpeg' : format;
  }
  const quality = Number(evidence.imageQuality);
  if (Number.isInteger(quality) && quality >= 1 && quality <= 100) {
    env.RUNLAB_SCREENSHOT_QUALITY = String(quality);
  }
  const scale = String(evidence.scale || '').toLowerCase();
  if (['css', 'device'].includes(scale)) env.RUNLAB_SCREENSHOT_SCALE = scale;
  return env;
}

function mapScreenshotMode(mode) {
  if (mode === 'always') return 'on';
  if (mode === 'only-on-failure') return 'only-on-failure';
  if (mode === 'off') return 'off';
  return null;
}

function buildEvidenceUseOverride(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  const use = {};
  const screenshotMode = mapScreenshotMode(evidence.screenshot);
  if (screenshotMode) {
    if (evidence.fullPage && screenshotMode !== 'off') {
      use.screenshot = { mode: screenshotMode, fullPage: true };
    } else {
      use.screenshot = screenshotMode;
    }
  }
  if (typeof evidence.video === 'string' && ['on', 'off', 'retain-on-failure', 'on-first-retry'].includes(evidence.video)) {
    use.video = evidence.video;
  }
  if (typeof evidence.trace === 'string' && ['on', 'off', 'retain-on-failure', 'on-first-retry'].includes(evidence.trace)) {
    use.trace = evidence.trace;
  }
  return Object.keys(use).length ? use : null;
}

/**
 * Snippet generado dentro del wrapper: corre DESPUÉS de que el config base
 * cargó sus `.env` con dotenv (`.env.test` gana) y reescribe `API_URL` hacia
 * `RUNLABQA_DOCKER_HOST` + amplía `NO_PROXY`/`no_proxy`. Así cubre también las
 * corridas que no inyectan envVars desde la UI, y es idempotente con la
 * reescritura hecha en el entorno de spawn.
 */
function buildDockerEnvSnippet(dockerHost) {
  const pattern = '^([a-zA-Z][\\w+.-]*://)([^/?#]*)([\\s\\S]*)$';
  return `
const RUNLAB_DOCKER_HOST = ${JSON.stringify(dockerHost)};
if (process.env.API_URL) {
  const dm = new RegExp(${JSON.stringify(pattern)}).exec(String(process.env.API_URL));
  if (dm) {
    const at = dm[2].lastIndexOf("@");
    const userinfo = at !== -1 ? dm[2].slice(0, at + 1) : "";
    let h = at !== -1 ? dm[2].slice(at + 1) : dm[2];
    let port = "";
    if (h.startsWith("[")) {
      const close = h.indexOf("]");
      if (close !== -1) { port = h.slice(close + 1); h = h.slice(0, close + 1); }
    } else {
      const colon = h.lastIndexOf(":");
      if (colon !== -1) { port = h.slice(colon); h = h.slice(0, colon); }
    }
    if (h) process.env.API_URL = dm[1] + userinfo + RUNLAB_DOCKER_HOST + port + dm[3];
  }
}
for (const k of ["NO_PROXY", "no_proxy"]) {
  if (!process.env[k]) process.env[k] = process.env[k === "NO_PROXY" ? "no_proxy" : "NO_PROXY"] || "";
  const parts = String(process.env[k] || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.includes(RUNLAB_DOCKER_HOST)) parts.push(RUNLAB_DOCKER_HOST);
  process.env[k] = parts.join(",");
}
`;
}

function createEvidenceConfigOverride(projectPath, evidence, resolverIp = '', dockerHost = '') {
  const useOverride = buildEvidenceUseOverride(evidence);
  const useResolver = Boolean(resolverIp);
  if (!useOverride && !useResolver && !dockerHost) return null;
  const configPath = findPlaywrightConfig(projectPath);
  if (!configPath) return null;

  const ext = path.extname(configPath).toLowerCase();
  const configDir = path.dirname(path.resolve(configPath));
  // Usar nombre relativo desde el mismo directorio para preservar resolución de rutas relativas del config base.
  const baseName = path.basename(configPath);
  const jsonOverride = JSON.stringify(useOverride || {});
  const ruleLiteral = JSON.stringify(`${HOST_RESOLVER_FLAG_PREFIX}MAP localhost ${resolverIp}`);
  // Con regla de resolución, el wrapper parchea `use`: fusiona el override de
  // evidencia y reemplaza el --host-resolver-rules del kit
  // (MAP localhost 127.0.0.1) por uno hacia el host. Se aplica al use global y
  // al de cada project: el kit define launchOptions dentro de los projects y
  // ahí gana sobre el use global. Sin regla se conserva el wrapper simple.
  const patchUseSnippet = useResolver ? `
const RESOLVER_RULE = ${ruleLiteral};
const patchUse = (u) => {
  if (!u) return u;
  const next = { ...u, ...override };
  const args = (u.launchOptions && u.launchOptions.args) || [];
  const filtered = args.filter((a) => !String(a).startsWith(${JSON.stringify(HOST_RESOLVER_FLAG_PREFIX)}));
  next.launchOptions = { ...(u.launchOptions || {}), args: [...filtered, RESOLVER_RULE] };
  return next;
};
const projects = Array.isArray(base && base.projects)
  ? base.projects.map((p) => ({ ...p, use: patchUse(p && p.use) }))
  : (base && base.projects);
` : '';
  const simpleExport = '{ ...base, use: { ...(base && base.use ? base.use : {}), ...override } }';
  const patchedExport = '{ ...base, use: patchUse(base && base.use), projects }';
  const dockerSnippet = dockerHost ? buildDockerEnvSnippet(dockerHost) : '';
  let wrapperExt = '.cjs';
  let content = '';

  if (ext === '.mjs') {
    wrapperExt = '.mjs';
    content = `import baseConfig from ${JSON.stringify('./' + baseName)};\nconst base = baseConfig && baseConfig.default ? baseConfig.default : baseConfig;\nconst override = ${jsonOverride};\n${dockerSnippet}${patchUseSnippet}export default ${useResolver ? patchedExport : simpleExport};\n`;
  } else if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    wrapperExt = ext;
    content = `import baseConfig from ${JSON.stringify('./' + baseName)};\nconst base: any = (baseConfig as any)?.default ?? baseConfig;\nconst override = ${jsonOverride} as any;\n${dockerSnippet}${patchUseSnippet}export default ${useResolver ? patchedExport : simpleExport};\n`;
  } else {
    wrapperExt = '.cjs';
    content = `const baseConfig = require(${JSON.stringify('./' + baseName)});\nconst base = baseConfig && baseConfig.default ? baseConfig.default : baseConfig;\nconst override = ${jsonOverride};\n${dockerSnippet}${patchUseSnippet}module.exports = ${useResolver ? patchedExport : simpleExport};\n`;
  }

  const wrapperPath = path.join(configDir, `.playwright.config.runlab-override.${Date.now()}${wrapperExt}`);
  fs.writeFileSync(wrapperPath, content, 'utf-8');
  return wrapperPath;
}

function toAssetPath(attachmentPath, projectPath, runAssetsDir) {
  if (!attachmentPath) return null;
  const abs = path.resolve(String(attachmentPath));
  const candidates = [
    { base: path.join(projectPath, 'test-results'), prefix: 'test-results' },
    { base: path.join(projectPath, 'playwright-report'), prefix: 'playwright-report' },
  ];
  for (const c of candidates) {
    const baseAbs = path.resolve(c.base);
    if (abs === baseAbs || abs.startsWith(baseAbs + path.sep)) {
      const rel = path.join(c.prefix, path.relative(baseAbs, abs)).replace(/\\/g, '/');
      const copied = path.join(runAssetsDir, rel);
      try {
        if (fs.existsSync(copied)) return rel;
      } catch {}
      return rel;
    }
  }
  // Fallback: if already inside runAssetsDir
  const assetsAbs = path.resolve(runAssetsDir);
  if (abs === assetsAbs || abs.startsWith(assetsAbs + path.sep)) {
    return path.relative(assetsAbs, abs).replace(/\\/g, '/');
  }
  return null;
}

function isImageAttachment(att) {
  if (!att) return false;
  const ct = String(att.contentType || '').toLowerCase();
  if (ct.startsWith('image/')) return true;
  const name = String(att.name || '').toLowerCase();
  return name.includes('screenshot') || /\.(png|jpe?g|gif|webp)$/i.test(String(att.path || ''));
}

/** Convierte las formas en que el reporter JSON entrega `body` a un Buffer. */
function attachmentBytes(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) {
    try { return Buffer.from(value); } catch { return null; }
  }
  if (typeof value === 'string') {
    try { return Buffer.from(value, 'base64'); } catch { return null; }
  }
  if (typeof value === 'object' && typeof value.base64 === 'string') {
    try { return Buffer.from(value.base64, 'base64'); } catch { return null; }
  }
  return null;
}

const IMAGE_SIGNATURES = [
  { ext: '.png', contentType: 'image/png', match: b => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: '.jpg', contentType: 'image/jpeg', match: b => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: '.gif', contentType: 'image/gif', match: b => b.length >= 6 && b.subarray(0, 4).toString('ascii') === 'GIF8' },
  { ext: '.webp', contentType: 'image/webp', match: b => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' },
  { ext: '.bmp', contentType: 'image/bmp', match: b => b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d },
];

/** Detecta el formato real por firma de bytes (no por el contentType declarado). */
function detectImageFormat(bytes) {
  if (!bytes || bytes.length < 8) return null;
  const found = IMAGE_SIGNATURES.find(s => s.match(bytes));
  return found ? { ext: found.ext, contentType: found.contentType } : null;
}

/** Registra incidencias de integridad sin interrumpir la corrida. */
function addIntegrityIssue(report, issue) {
  if (!report.integrity || typeof report.integrity !== 'object') {
    report.integrity = { issues: [], missingScreenshots: [], invalidImages: [] };
  }
  report.integrity.issues.push(issue);
  if (issue.type === 'missing-screenshot') {
    report.integrity.missingScreenshots.push({ testId: issue.testId, name: issue.name });
  }
  if (issue.type === 'invalid-image') {
    report.integrity.invalidImages.push({ testId: issue.testId, name: issue.name, message: issue.message });
  }
  if (report.summary) report.summary.integrityIssues = report.integrity.issues.length;
}

/** Normaliza nombres de captura igual que el helper del kit de Playwright. */
function normalizeCaptureName(value) {
  const cleaned = String(value || '')
    .trim()
    .replace(/^screenshot-+/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return `screenshot-${cleaned || 'capture'}`;
}

/** Compara las anotaciones `expected-screenshot` con los adjuntos reales. */
function checkScreenshotIntegrity(report) {
  for (const test of (report.tests || [])) {
    const expected = Array.isArray(test.expectedScreenshots) ? test.expectedScreenshots : [];
    if (!expected.length) continue;
    const actual = (test.attachments || []).map(a => String((a && a.name) || ''));
    const actualNormalized = new Set(actual.map(normalizeCaptureName));
    for (const name of expected) {
      if (actual.includes(name) || actualNormalized.has(normalizeCaptureName(name))) continue;
      addIntegrityIssue(report, {
        type: 'missing-screenshot',
        testId: test.id || null,
        name,
        message: `Captura declarada pero no generada: ${name}`,
      });
    }
  }
  return report.integrity || { issues: [], missingScreenshots: [], invalidImages: [] };
}

/**
 * Escribe un adjunto que solo traía bytes en memoria dentro de los assets de
 * la corrida. Devuelve true cuando se persistió; los inválidos se dejan para
 * que la comprobación de integridad los registre sin abortar la corrida.
 */
function persistBodyImageAttachment(att, runAssetsDir, report, testId) {
  const bytes = attachmentBytes(att[ATTACHMENT_BYTES]);
  if (!bytes) return false;
  const format = detectImageFormat(bytes);
  delete att[ATTACHMENT_BYTES];
  if (!format) {
    if (isImageAttachment(att)) {
      addIntegrityIssue(report, {
        type: 'invalid-image',
        testId: testId || null,
        name: att.name || '(sin nombre)',
        message: 'Adjunto declarado como imagen con bytes no válidos',
      });
    }
    return false;
  }

  const folder = path.join(runAssetsDir, 'attachments');
  safeMkdir(folder);
  const stem = sanitizeFilePart(String(att.name || 'screenshot').replace(/\.[a-z0-9]+$/i, ''));
  let fileName = `${stem}${format.ext}`;
  let counter = 2;
  while (fs.existsSync(path.join(folder, fileName))) {
    fileName = `${stem}-${counter++}${format.ext}`;
  }
  fs.writeFileSync(path.join(folder, fileName), bytes);

  att.path = path.join(folder, fileName);
  att.name = fileName.replace(/\.[^.]+$/, '');
  att.contentType = format.contentType;
  return true;
}

/** Lee las dimensiones reales de una imagen desde su cabecera (si están disponibles). */
function readImageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    let head;
    try {
      head = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 262144));
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const bytes = head;
    if (!detectImageFormat(bytes)) return null;
    const isPng = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (isPng && bytes.length >= 24) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      let offset = 2;
      const sof = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset++; continue; }
        const marker = bytes[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        if (sof.includes(marker)) {
          return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
        }
        if (length < 2) break;
        offset += 2 + length;
      }
      return null;
    }
    if (bytes.subarray(0, 4).toString('ascii') === 'GIF8' && bytes.length >= 10) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
      if (bytes.length >= 30 && bytes.subarray(12, 16).toString('ascii') === 'VP8X') {
        return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      }
    }
    if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
      return { width: bytes.readUInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) };
    }
  } catch {}
  return null;
}

/** Comprueba la firma de una imagen ya escrita en disco. */
function fileHasValidImageSignature(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 32));
      fs.readSync(fd, head, 0, head.length, 0);
      return !!detectImageFormat(head);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Distingue las capturas declaradas por el test de los artefactos automáticos de fallo. */
function evidenceSourceFor(att) {
  const name = String((att && att.name) || '').toLowerCase();
  const ct = String((att && att.contentType) || '').toLowerCase();
  if (name === 'screenshot' || name === 'trace' || name === 'video' ||
      ct.startsWith('video/') || ct === 'application/zip') {
    return 'failure-artifact';
  }
  return 'capture';
}

/** Añade estado, origen y dimensiones a cada adjunto ya persistido. */
function enrichEvidenceMetadata(report, runAssetsDir) {
  for (const test of (report.tests || [])) {
    for (const att of (test.attachments || [])) {
      if (!att || !att.assetPath) continue;
      att.status = test.status;
      att.source = 'report';
      att.evidenceSource = evidenceSourceFor(att);
      att.captureName = att.name || null;
      if (isImageAttachment(att) && (att.width == null || att.height == null)) {
        const dims = readImageDimensions(path.join(runAssetsDir, att.assetPath));
        if (dims) {
          att.width = dims.width;
          att.height = dims.height;
        }
      }
    }
  }
}

function normalizeReportAssets(report, projectPath, runAssetsDir) {
  let previewImage = null;
  for (const test of (report.tests || [])) {
    if (!Array.isArray(test.attachments)) continue;
    for (const att of test.attachments) {
      // Adjuntos `body`-only: se escriben en disco antes de calcular assetPath.
      if (!att.path && att[ATTACHMENT_BYTES] && isImageAttachment(att)) {
        persistBodyImageAttachment(att, runAssetsDir, report, test.id);
      } else if (att[ATTACHMENT_BYTES]) {
        delete att[ATTACHMENT_BYTES];
      }
      const assetPath = toAssetPath(att.path, projectPath, runAssetsDir);
      if (assetPath) att.assetPath = assetPath;
      if (!assetPath || !isImageAttachment(att)) continue;

      // Un adjunto declarado como imagen debe tener bytes de imagen válidos.
      // Se valida la copia en assets o, si aún no existe, el archivo original.
      const filePath = [path.join(runAssetsDir, assetPath), att.path].find(p => p && fs.existsSync(p));
      if (!filePath || !fileHasValidImageSignature(filePath)) {
        addIntegrityIssue(report, {
          type: 'invalid-image',
          testId: test.id || null,
          name: att.name || '(sin nombre)',
          message: 'Adjunto declarado como imagen con firma no válida',
        });
        delete att.assetPath;
        continue;
      }
      if (!previewImage) previewImage = assetPath;
    }
  }
  if (!report.summary || typeof report.summary !== 'object') report.summary = {};
  report.summary.previewImage = previewImage;
  enrichEvidenceMetadata(report, runAssetsDir);
}

function resolveFailureEvidenceFolder(projectPath, configuredPath) {
  if (configuredPath && String(configuredPath).trim()) return String(configuredPath).trim();
  if (projectPath) return path.join(projectPath, 'reports', 'errors');
  return '';
}

function sanitizeFilePart(value, max = 80) {
  const s = String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return 'evidence';
  return s.length > max ? s.slice(0, max) : s;
}

function isPublishableEvidence(att) {
  if (!att) return false;
  const ct = String(att.contentType || '').toLowerCase();
  const name = String(att.name || '').toLowerCase();
  const p = String(att.path || att.assetPath || '').toLowerCase();
  if (ct.startsWith('image/') || ct.startsWith('video/')) return true;
  if (ct === 'application/zip' || ct === 'text/markdown' || ct === 'text/plain') return true;
  if (name.includes('screenshot') || name.includes('trace') || name.includes('video') || name.includes('error-context')) return true;
  return /\.(png|jpe?g|gif|webp|bmp|webm|mp4|zip|md|txt)$/i.test(p);
}

function testProject(test) {
  if (test && test.project) return String(test.project).trim();
  const match = String((test && test.id) || '').match(/\[([^\]]+)\]\s*$/);
  return match ? match[1].trim() : '';
}

/**
 * Publica la evidencia de tests passed/failed/error en la carpeta global.
 * Las capturas declaradas conviven con los artefactos automáticos de fallo
 * (screenshot, trace, vídeo); un manifiesto guarda su metadato para que
 * `/api/errors/images` pueda mostrar estado, origen y dimensiones.
 */
function publishEvidence(report, runAssetsDir, projectPath, options = {}) {
  const folder = resolveFailureEvidenceFolder(projectPath, options.errorImagesPath);
  if (!folder) return;
  try { safeMkdir(folder); } catch { return; }

  const published = {};
  for (const test of (report.tests || [])) {
    if (!['passed', 'failed', 'error'].includes(test.status)) continue;
    if (!Array.isArray(test.attachments)) continue;
    const project = testProject(test);
    let idx = 0;
    for (const att of test.attachments) {
      if (!att || !att.assetPath || !isPublishableEvidence(att)) continue;
      const src = path.join(runAssetsDir, att.assetPath);
      try {
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
      } catch { continue; }

      idx++;
      const ext = path.extname(att.assetPath) || path.extname(att.path || '') || '.bin';
      const parts = [
        sanitizeFilePart(report.id),
        sanitizeFilePart(test.id, 120),
        ...(project ? [sanitizeFilePart(project, 40)] : []),
        String(idx).padStart(2, '0'),
      ];
      const base = parts.join('__') + ext;
      const dest = path.join(folder, base);
      try { fs.copyFileSync(src, dest); } catch { continue; }

      const displayName = att.name || path.basename(att.assetPath);
      published[base] = {
        name: displayName,
        displayName,
        status: test.status,
        evidenceSource: att.evidenceSource || evidenceSourceFor(att),
        testId: test.id || null,
        project: project || null,
        reportId: report.id || null,
        reportTimestamp: report.timestamp || null,
        contentType: att.contentType || null,
        assetPath: att.assetPath,
        width: att.width ?? null,
        height: att.height ?? null,
      };
    }
  }

  try {
    fs.writeFileSync(path.join(folder, EVIDENCE_MANIFEST), JSON.stringify({ version: 1, items: published }, null, 2), 'utf-8');
  } catch {}
}

function deriveSummary(tests, jsonStats, durationSec) {
  const passed = tests.filter(t => t.status === 'passed').length;
  const failed = tests.filter(t => t.status === 'failed').length;
  const errors = tests.filter(t => t.status === 'error').length;
  const skipped = tests.filter(t => t.status === 'skipped').length;
  const total = tests.length || (jsonStats ? (jsonStats.expected || 0) + (jsonStats.unexpected || 0) + (jsonStats.skipped || 0) + (jsonStats.flaky || 0) : 0);
  return { total, passed, failed, errors, skipped, duration: durationSec };
}

/** Conserva solo los últimos caracteres de salida de un stream para diagnósticos. */
function createTailCapture(limit = 4000) {
  let buffer = '';
  return {
    push(chunk) {
      buffer = (buffer + String(chunk)).slice(-limit);
    },
    text() {
      return buffer.trim();
    },
  };
}

/** Primera línea que parece el error real de Playwright (`Error: ...`). */
function firstErrorLine(output) {
  const line = String(output || '').split(/\r?\n/).find((l) => /^\s*Error\b/i.test(l));
  return line ? line.trim() : '';
}

/** Recorta una salida conservando el final, para adjuntarla a un mensaje. */
function trimOutput(output, limit = 600) {
  const text = String(output || '').trim();
  if (text.length <= limit) return text;
  return '…' + text.slice(-limit);
}

/**
 * Cita un argumento para que sobreviva al shell usado por `spawn` con
 * `shell: true` (Node une file+args con espacios, sin escapar). Sin esto, un
 * `--grep` con alternancia `(?:a|b)` rompe la línea de comandos:
 * `/bin/sh: syntax error: unexpected "("`.
 */
function shellQuoteArg(value) {
  const s = String(value);
  if (process.platform === 'win32') {
    // cmd.exe: comillar cuando hay espacios o caracteres especiales.
    if (!s || !/[\s"&|<>^()!;,]/.test(s)) return s;
    return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  }
  // sh: sin comillas, los metacaracteres ( | & < > $ ` \ " ' y espacio)
  // se interpretan. Lo seguro pasa tal cual; el resto va entre comillas simples.
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// --- Variante docker -------------------------------------------------------
// Cuando la API corre en un contenedor, el `.env` del kit sigue apuntando a
// localhost/127.0.0.1, que dentro del contenedor es el propio contenedor y no
// el host donde viven los AUT. `RUNLABQA_DOCKER_HOST` (editable desde /env)
// declara la dirección del host; solo se aplica si el proceso está en Docker,
// para que la corrida nativa no cambie de comportamiento.

const DOCKER_HOST_ENV_KEY = 'RUNLABQA_DOCKER_HOST';
const HOST_RESOLVER_FLAG_PREFIX = '--host-resolver-rules=';

function isDockerRuntime() {
  const forced = process.env.RUNLABQA_IN_DOCKER;
  if (forced === '1') return true;
  if (forced === '0') return false;
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
}

/** Reemplaza solo el host de una URL conservando esquema, puerto, ruta y formato. */
function rewriteUrlHost(value, host) {
  const s = String(value);
  const m = /^([a-zA-Z][\w+.-]*:\/\/)([^/?#]*)([\s\S]*)$/.exec(s);
  if (!m) return s;
  const at = m[2].lastIndexOf('@');
  const userinfo = at !== -1 ? m[2].slice(0, at + 1) : '';
  let currentHost = at !== -1 ? m[2].slice(at + 1) : m[2];
  let port = '';
  if (currentHost.startsWith('[')) {
    const close = currentHost.indexOf(']');
    if (close === -1) return s;
    port = currentHost.slice(close + 1);
    currentHost = currentHost.slice(0, close + 1);
  } else {
    const colon = currentHost.lastIndexOf(':');
    if (colon !== -1) {
      port = currentHost.slice(colon);
      currentHost = currentHost.slice(0, colon);
    }
  }
  if (!currentHost) return s;
  const newHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return m[1] + userinfo + newHost + port + m[3];
}

/**
 * Prepara el entorno de la corrida para la variante docker: reescribe
 * `API_URL` hacia `RUNLABQA_DOCKER_HOST` (el login de global-setup es
 * Node-side y Node no participa en la regla de resolución del navegador) y
 * agrega el host a `NO_PROXY`/`no_proxy` para que Chromium y el request
 * context de Playwright no manden esos pedidos por el proxy del contenedor.
 * `BASE_URL` NO se reescribe: el navegador llega vía `--host-resolver-rules`
 * y así el origen (`https://localhost:5000`) y el CORS quedan idénticos a la
 * corrida nativa.
 */
function buildDockerHostEnv(envVars) {
  const source = envVars && typeof envVars === 'object' ? envVars : {};
  const host = String(source[DOCKER_HOST_ENV_KEY] || '').trim();
  if (!host) return { env: source, host: '' };
  const env = { ...source };
  if (env.API_URL) env.API_URL = rewriteUrlHost(env.API_URL, host);
  for (const key of ['NO_PROXY', 'no_proxy']) {
    if (env[key] === undefined || env[key] === '') {
      // Si solo existe la otra variante de caso, sembrarla para no perder sus
      // hosts al crear la que falta.
      const sibling = key === 'NO_PROXY' ? env.no_proxy : env.NO_PROXY;
      if (sibling) env[key] = sibling;
    }
    const parts = String(env[key] || '').split(',').map((p) => p.trim()).filter(Boolean);
    if (!parts.includes(host)) parts.push(host);
    env[key] = parts.join(',');
  }
  return { env, host };
}

/** IP literal o resolución del alias (p. ej. host.docker.internal vía /etc/hosts). */
async function resolveHostIp(host) {
  if (!host) return '';
  if (net.isIP(host)) return host;
  try {
    const { address } = await dns.promises.lookup(host);
    return address || '';
  } catch {
    return '';
  }
}

/**
 * Lee una variable de los archivos `.env` del kit con la misma precedencia que
 * `playwright.config.ts` (`.env.test` primero, `.env` después; dotenv no pisa
 * lo ya cargado). Sirve cuando la corrida no inyecta envVars (envSource none).
 */
function readKitEnvValue(projectPath, key) {
  if (!projectPath || !key) return '';
  for (const name of ['.env.test', '.env']) {
    try {
      const full = path.join(projectPath, name);
      if (!fs.existsSync(full)) continue;
      const entry = readEnv(full).find((v) => !v.isComment && v.key === key);
      const value = entry ? String(entry.value || '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2') : '';
      if (value) return value;
    } catch {
      // archivo ilegible: continuar con el siguiente
    }
  }
  return '';
}

/**
 * Clasifica una corrida que terminó sin resultados parseables y redacta un
 * mensaje accionable para la UI. Usa el código de salida, las últimas líneas
 * de stdout/stderr y el estado del reporte JSON. El orden importa: primero
 * las señales textuales de Playwright, después el archivo y por último el
 * caso genérico.
 */
function classifyRunFailure({
  aborted = false,
  spawnError = null,
  exitCode = null,
  reportPath = '',
  jsonExists = false,
  jsonParseError = null,
  stdoutTail = '',
  stderrTail = '',
  project = '',
  grep = '',
} = {}) {
  const output = [stderrTail, stdoutTail].filter((s) => s && s.trim()).join('\n').trim();
  const scope = [project ? `proyecto "${project}"` : '', grep ? `filtro "${grep}"` : '']
    .filter(Boolean).join(', ');

  if (aborted) return { code: 'aborted', message: 'Ejecución abortada' };

  if (spawnError) {
    return {
      code: 'spawn-error',
      message: `No se pudo lanzar el comando de Playwright (${spawnError.message}). ` +
        'Verifica que exista en el servidor y que las dependencias del proyecto estén instaladas.',
    };
  }

  // Shell sin el comando: "sh: 1: npx: not found", "command not found", ENOENT…
  if (/(?:command not found|: not found\b|not recognized as an internal or external command|ENOENT)/i.test(output)) {
    return {
      code: 'command-not-found',
      message: 'El comando de Playwright no se encontró en el servidor. ' +
        'Revisa el comando configurado en el perfil (npx playwright) y ejecuta `npm install` en el proyecto AUT.' +
        (output ? `\n\n${trimOutput(output, 300)}` : ''),
    };
  }

  // El shell rechazó la línea de comandos (p. ej. un grep sin citar).
  const shellErrorLine = output.split(/\r?\n/).find((l) => /syntax error[: ]/i.test(l)) || '';
  if (shellErrorLine) {
    return {
      code: 'malformed-command',
      message: `El shell rechazó el comando de Playwright (${shellErrorLine.trim()}). ` +
        'Revisa los argumentos de la corrida (filtro de títulos, rutas con espacios) y el comando del perfil.' +
        (output ? `\n\n${trimOutput(output, 300)}` : ''),
    };
  }

  // Proyecto inexistente: 'Project(s) X not found. Available projects: "a", "b"'.
  const projectMatch = output.match(/Project\(s\) (.+?) not found\. Available projects: (.+)/i);
  if (projectMatch || /No projects matched/i.test(output)) {
    const asked = projectMatch ? projectMatch[1].trim() : project;
    const available = projectMatch
      ? projectMatch[2].trim().replace(/[.\s]+$/, '')
      : ((output.match(/Available projects: (.+)/i) || [])[1] || '').trim().replace(/[.\s]+$/, '');
    return {
      code: 'unknown-project',
      message: `El proyecto "${asked || '?'}" no existe en la configuración de Playwright del AUT.` +
        (available ? ` Proyectos disponibles: ${available}.` : '') +
        ' Selecciona un proyecto válido y vuelve a ejecutar.',
    };
  }

  // Selección vacía: 'No tests found' (grep, archivos o proyecto filtran todo).
  if (/No tests found/i.test(output)) {
    return {
      code: 'no-tests-matched',
      message: `Playwright no encontró ningún test para la selección${scope ? ` (${scope})` : ''}. ` +
        'Comprueba que los archivos y títulos elegidos sigan vigentes en el kit.',
    };
  }

  if (jsonParseError) {
    return {
      code: 'corrupt-report',
      message: `El reporte JSON de Playwright quedó ilegible (${jsonParseError.message}). ` +
        'La corrida probablemente terminó de forma abrupta; revisa la consola del run.',
    };
  }

  const cause = firstErrorLine(output);
  const tailBlock = output ? `\n\nÚltimas líneas de salida:\n${trimOutput(output)}` : '';

  if (jsonExists) {
    const codeLabel = exitCode === null ? '' : ` (código ${exitCode})`;
    const head = exitCode === 0
      ? 'Playwright terminó correctamente pero el reporte no contiene tests'
      : `Playwright terminó con error${codeLabel} y el reporte no contiene tests`;
    return {
      code: exitCode === 0 ? 'empty-report' : 'playwright-failed',
      message: `${head}${scope ? ` (${scope})` : ''}.` + (cause ? ` Causa: ${cause}` : '') + tailBlock,
    };
  }

  if (exitCode === 0) {
    return {
      code: 'missing-report',
      message: `Playwright terminó correctamente pero no escribió el reporte JSON en ${reportPath}. ` +
        'Suele deberse a una versión antigua de @playwright/test que ignora PLAYWRIGHT_JSON_OUTPUT_FILE; ' +
        'actualiza el kit o revisa el reporter "json" de la config.',
    };
  }

  return {
    code: 'playwright-failed',
    message: `Playwright terminó con error${exitCode === null ? '' : ` (código ${exitCode})`} y no generó el reporte JSON.` +
      (cause ? ` Causa: ${cause}` : '') + tailBlock,
  };
}

async function runTests(io, profileId, testIds, projectPath, playwrightCmd = 'npx playwright', envVars = {}, paramsByTest = {}, reportsDir = DEFAULT_REPORTS_DIR, options = {}) {
  const s = _state(profileId);
  s.running = true;
  s.aborted = false;
  s.currentProc = null;
  runtime.start(io, profileId, 'tests');

  const startTime = Date.now();
  const reportId = (options && options.reportId) || `report_${Date.now()}`;
  const runAssetsDir = path.join(reportsDir, reportId, 'assets');
  const jsonOutPath = path.join(reportsDir, `${reportId}.result.json`);
  safeMkdir(reportsDir);
  safeMkdir(runAssetsDir);

  const ids = Array.isArray(testIds) ? testIds : [];
  const usedProject = (options && options.project) || (paramsByTest && paramsByTest.__project) || null;
  const projectPayload = usedProject ? { project: usedProject } : {};
  emit(io, profileId, 'execution:started', {
    total: ids.length,
    ...projectPayload,
  });

  // Variante docker: traduce RUNLABQA_DOCKER_HOST a un entorno usable
  // (API_URL + no_proxy) y a la regla de resolución del navegador. Si la UI no
  // inyecta envVars (envSource none), la var se lee del .env del kit con la
  // misma precedencia que dotenv y la reescritura post-dotenv la hace el
  // wrapper de config.
  const dockerHostEnv = isDockerRuntime()
    ? buildDockerHostEnv(envVars)
    : { env: envVars || {}, host: '' };
  let dockerHost = dockerHostEnv.host;
  if (isDockerRuntime() && !dockerHost) {
    dockerHost = readKitEnvValue(projectPath, DOCKER_HOST_ENV_KEY);
  }
  let resolverIp = '';
  if (dockerHost) {
    resolverIp = await resolveHostIp(dockerHost);
    const dockerLog = '[playwrightRunner] Variante docker: ' +
      `RUNLABQA_DOCKER_HOST=${dockerHost}` +
      (dockerHostEnv.env.API_URL && dockerHostEnv.env.API_URL !== (envVars || {}).API_URL
        ? ` | API_URL=${dockerHostEnv.env.API_URL}` : '') +
      (resolverIp
        ? ` | ${HOST_RESOLVER_FLAG_PREFIX}MAP localhost ${resolverIp}`
        : ' | sin IP resoluble: sin regla de resolución del navegador') +
      ` | no_proxy+=${dockerHost}`;
    console.log(dockerLog);
    emit(io, profileId, 'test:output', { id: ids[0] || '', line: dockerLog + '\n', ...projectPayload });
  }

  let overrideConfigPath = null;
  const evidence = options && options.evidence;
  if (evidence || dockerHost) {
    try {
      overrideConfigPath = createEvidenceConfigOverride(projectPath, evidence, resolverIp, dockerHost);
    } catch (e) {
      // No bloquear ejecución si falla el override; se usará config del proyecto.
      console.warn('[playwrightRunner] No se pudo aplicar override de evidencias:', e && e.message ? e.message : e);
      overrideConfigPath = null;
    }
  }

  // El perfil de evidencia gobierna la captura: se inyecta después de envVars
  // para que la configuración guardada gane sobre valores genéricos del entorno.
  const evidenceEnv = buildEvidenceEnv(evidence);
  const effectiveEvidenceEnv = { ...EVIDENCE_ENV_DEFAULTS, ...evidenceEnv };
  const evidenceLog = '[playwrightRunner] Evidencia efectiva: ' +
    Object.entries(effectiveEvidenceEnv).map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(evidenceLog);
  emit(io, profileId, 'test:output', { id: ids[0] || '', line: evidenceLog + '\n', ...projectPayload });

  const { cmd, baseArgs } = resolveCmd(playwrightCmd);
  const args = buildArgs(baseArgs, ids, paramsByTest, options, overrideConfigPath);

  let lineBuffer = '';
  let completedSeen = 0;
  const totalForProgress = ids.length || 0;

  // Diagnóstico de la corrida: últimas líneas de cada stream y resultado del
  // proceso, para explicar el caso en el que no haya reporte JSON.
  const stdoutTail = createTailCapture();
  const stderrTail = createTailCapture();
  let exitCode = null;
  let spawnError = null;

  const proc = spawn(shellQuoteArg(cmd), args.map(shellQuoteArg), {
    cwd: projectPath,
    shell: true,
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      ...(dockerHostEnv.env || {}),
      ...evidenceEnv,
      // Intento de dirigir salida JSON a archivo cuando se usa reporter json
      PLAYWRIGHT_JSON_OUTPUT_NAME: jsonOutPath,
      PLAYWRIGHT_JSON_OUTPUT_FILE: jsonOutPath,
    }
  });
  s.currentProc = proc;

  proc.stdout.on('data', (data) => {
    const text = data.toString();
    stdoutTail.push(text);
    lineBuffer += text;
    const lines = lineBuffer.split(/\r?\n/);
    lineBuffer = lines.pop() || '';
    for (const line of lines) handleLine(io, profileId, line, ids, () => {
      completedSeen++;
      if (totalForProgress > 0) {
        emit(io, profileId, 'progress', {
          current: Math.min(completedSeen, totalForProgress),
          total: totalForProgress,
          percentage: Math.round((Math.min(completedSeen, totalForProgress) / totalForProgress) * 100)
        });
      }
    }, usedProject);
  });

  proc.stderr.on('data', (data) => {
    const text = data.toString();
    stderrTail.push(text);
    emit(io, profileId, 'test:output', { id: ids[0] || '', line: text, ...projectPayload });
  });

  await new Promise((resolveClose) => {
    proc.on('close', (code) => {
      exitCode = code;
      resolveClose();
    });
    proc.on('error', (err) => {
      spawnError = err;
      resolveClose();
    });
  });

  const totalDuration = (Date.now() - startTime) / 1000;

  // Intentar cargar JSON de resultados (archivo o stdout embebido no disponible aquí;
  // si no existe, generamos un reporte mínimo a partir de lo conocido).
  let json = null;
  let jsonExists = false;
  let jsonParseError = null;
  try {
    jsonExists = fs.existsSync(jsonOutPath);
    if (jsonExists) json = JSON.parse(fs.readFileSync(jsonOutPath, 'utf-8'));
  } catch (e) {
    json = null;
    jsonParseError = e instanceof Error ? e : new Error(String(e));
  }

  let tests = json ? flattenJsonReport(json, projectPath) : [];
  if (!tests.length && ids.length) {
    // Fallback: resultados mínimos con un diagnóstico accionable (código de
    // salida, últimas líneas de Playwright y estado del reporte) en lugar del
    // mensaje genérico anterior.
    const grepUsed = options.grep || (paramsByTest && paramsByTest.__grep) || deriveGrep(ids) || '';
    const diagnostic = classifyRunFailure({
      aborted: s.aborted,
      spawnError,
      exitCode,
      reportPath: jsonOutPath,
      jsonExists,
      jsonParseError,
      stdoutTail: stdoutTail.text(),
      stderrTail: stderrTail.text(),
      project: usedProject || '',
      grep: grepUsed,
    });
    const rawOutput = [stderrTail.text(), stdoutTail.text()].filter(Boolean).join('\n').trim();
    if (diagnostic.code !== 'aborted') {
      // La UI ya muestra este evento como toast + línea en la consola.
      emit(io, profileId, 'execution:warning', { message: diagnostic.message.split('\n')[0] });
    }
    tests = ids.map((id) => ({
      id,
      status: 'error',
      duration: 0,
      output: trimOutput(rawOutput, 2000),
      errorMsg: diagnostic.message,
      attachments: [],
    }));
  }

  const summary = deriveSummary(tests, json && json.stats, totalDuration);

  const report = {
    id: reportId,
    timestamp: new Date().toISOString(),
    project: usedProject,
    summary,
    tests,
    evidenceEnv: effectiveEvidenceEnv,
  };

  // Copiar assets de Playwright (HTML report y test-results) al workspace del run.
  try { copyDirSync(path.join(projectPath, 'playwright-report'), path.join(runAssetsDir, 'playwright-report')); } catch {}
  try { copyDirSync(path.join(projectPath, 'test-results'), path.join(runAssetsDir, 'test-results')); } catch {}

  // Normalizar adjuntos a rutas de assets servibles y calcular imagen de preview del reporte.
  try { normalizeReportAssets(report, projectPath, runAssetsDir); } catch {}

  // Verificar que todas las capturas declaradas por anotación se generaron.
  try { checkScreenshotIntegrity(report); } catch {}

  // Publicar capturas de tests passed/failed/error a la carpeta global (galería de evidencias).
  try { publishEvidence(report, runAssetsDir, projectPath, options); } catch {}

  // Reporte Markdown opcional generado por la suite. Se ejecuta también en
  // corridas abortadas y nunca bloquea el resultado ni los eventos existentes.
  if (options && options.testReportEnabled) {
    try {
      const found = markdownTestReports.findMarkdownTestReport({
        projectPath,
        testReportPath: options.testReportPath || '',
        startedAt: startTime,
        runAssetsDir,
        reportsDir,
      });
      if (!found.ok) {
        markdownTestReports.applyMarkdownReportDiagnostic(report, found);
      } else {
        const attached = markdownTestReports.attachMarkdownTestReport(report, {
          source: found,
          runAssetsDir,
          reportId,
          profileId,
          reportsDir,
        });
        if (!attached.ok) {
          markdownTestReports.applyMarkdownReportDiagnostic(report, attached);
        }
      }
    } catch (e) {
      markdownTestReports.applyMarkdownReportDiagnostic(
        report,
        markdownTestReports.diagnostic('scan-error')
      );
      try {
        console.warn('[playwrightRunner] reporte Markdown omitido:', e && e.message ? e.message : e);
      } catch {}
    }
  }

  safeMkdir(reportsDir);
  fs.writeFileSync(path.join(reportsDir, `${reportId}.json`), JSON.stringify(report, null, 2));

  // Limpieza de archivos temporales
  try { if (fs.existsSync(jsonOutPath)) fs.unlinkSync(jsonOutPath); } catch {}
  try { if (overrideConfigPath && fs.existsSync(overrideConfigPath)) fs.unlinkSync(overrideConfigPath); } catch {}

  if (s.aborted) {
    emit(io, profileId, 'execution:aborted', { reportId, completed: completedSeen, total: ids.length, summary });
  } else {
    emit(io, profileId, 'execution:completed', { reportId, summary });
  }

  s.running = false;
  s.currentProc = null;
  runtime.stop(io, profileId, 'tests');

  return { reportId, summary, tests };
}

/** Escapa un título para usarlo como patrón literal dentro de `--grep`. */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Extrae los títulos de los ids `archivo::título` seleccionados. */
function titlesFromTestIds(testIds) {
  const titles = [];
  for (const id of (testIds || [])) {
    const raw = String(id);
    const separator = raw.indexOf('::');
    if (separator === -1) continue;
    const title = raw.slice(separator + 2).trim();
    if (title) titles.push(title);
  }
  return [...new Set(titles)];
}

/** Deriva un `--grep` alternado y escapado cuando no hay uno explícito. */
function deriveGrep(testIds) {
  const titles = titlesFromTestIds(testIds);
  if (!titles.length) return null;
  if (titles.length === 1) return escapeRegExp(titles[0]);
  return `(?:${titles.map(escapeRegExp).join('|')})`;
}

function buildArgs(baseArgs, testIds, paramsByTest, options = {}, overrideConfigPath = null) {
  const args = [...baseArgs, 'test'];

  if (overrideConfigPath) {
    args.push('-c', overrideConfigPath);
  }

  // Selección: paths/ids. Si vienen como "file::title", pasamos el archivo como target.
  const targets = [];
  for (const id of (testIds || [])) {
    const s = String(id);
    const file = s.includes('::') ? s.split('::')[0] : s;
    if (file) targets.push(file);
  }
  const uniqTargets = [...new Set(targets)];
  args.push(...uniqTargets);

  const project = options.project || (paramsByTest && paramsByTest.__project) || null;
  const explicitGrep = options.grep || (paramsByTest && paramsByTest.__grep) || null;
  const grep = explicitGrep || deriveGrep(testIds);
  const workers = options.workers || (paramsByTest && paramsByTest.__workers) || null;

  if (project) args.push(`--project=${project}`);
  if (grep) args.push('-g', String(grep));
  if (workers) args.push(`--workers=${workers}`);

  // reporters: line para streaming + json (salida dirigida por env vars)
  args.push('--reporter=line,json');
  return args;
}

function handleLine(io, profileId, line, ids, onCompleted, project = null) {
  const text = String(line || '');
  if (!text.trim()) return;
  const projectPayload = project ? { project } : {};

  // Emitir salida cruda para visibilidad
  emit(io, profileId, 'test:output', { id: ids[0] || '', line: text, ...projectPayload });

  // Heurística: líneas de resultado del reporter line/list suelen contener ✓, ✘, x, ok, passed/failed/skipped
  // Ejemplos: "  ✓  1 [chromium] › file.spec.ts:3:5 › title (1s)" o con símbolos unicode.
  const completedMatch = /(\u2713|✓|✔|passed|\u2718|✘|×|failed|\u23ED|skipped|\u00B7)/i.test(text) && /(›|>|\]|::)/.test(text);
  if (completedMatch) {
    // Intentar extraer id/título aproximado
    const approxId = extractIdFromLine(text, ids);
    const status = /(\u2718|✘|×|failed)/i.test(text) ? 'failed' : (/skipped|\u23ED/i.test(text) ? 'skipped' : 'passed');
    // Emitir started+completed mínimos para alimentar UI en vivo (si no hay JSON streaming fino)
    emit(io, profileId, 'test:started', { id: approxId, index: 0, total: ids.length, ...projectPayload });
    emit(io, profileId, 'test:completed', { id: approxId, status, duration: 0, output: text, errorMsg: status === 'failed' ? text.trim() : '', attachments: [], ...projectPayload });
    onCompleted();
  }
}

function extractIdFromLine(text, ids) {
  // Buscar coincidencia por archivo::título conocido en la línea
  for (const id of (ids || [])) {
    const parts = String(id).split('::');
    const title = parts[parts.length - 1];
    if (title && text.includes(title)) return id;
    const file = parts[0];
    if (file && text.includes(file)) return id;
  }
  return (ids && ids[0]) || '';
}

module.exports = {
  runTests,
  abortExecution,
  isRunning,
  buildArgs,
  deriveGrep,
  classifyRunFailure,
  shellQuoteArg,
  createEvidenceConfigOverride,
  isDockerRuntime,
  rewriteUrlHost,
  buildDockerHostEnv,
  resolveHostIp,
  readKitEnvValue,
  DOCKER_HOST_ENV_KEY,
  buildEvidenceEnv,
  EVIDENCE_ENV_DEFAULTS,
  collectAttachments,
  flattenJsonReport,
  normalizeReportAssets,
  checkScreenshotIntegrity,
  addIntegrityIssue,
  normalizeCaptureName,
  detectImageFormat,
  readImageDimensions,
  enrichEvidenceMetadata,
  publishEvidence,
  attachmentBytes,
  ATTACHMENT_BYTES,
  EVIDENCE_MANIFEST,
};
