// Configuración de las aplicaciones bajo prueba. Todo es aditivo: perfiles sin
// `runtimeApps` siguen funcionando exactamente igual que antes.
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HEALTH_EXPECTED = ['http', '2xx', 'json'];
const SHELL_META_RE = /[;&|`$<>\n\r]/;
const SECRET_ARG_RE = /(?:token|password|secret|credential|api[_-]?key|authorization|cookie)\s*=/i;
const SECRET_ENV_RE = /(?:token|password|secret|credential|api[_-]?key|authorization|cookie)/i;
const DEFAULT_ALLOWED_COMMANDS = [
  'make', 'npm', 'npx', 'node', 'python', 'python3', 'php', 'symfony',
];
const DEFAULT_START_TIMEOUT_MS = 60000;
const MIN_START_TIMEOUT_MS = 1000;
const MAX_START_TIMEOUT_MS = 300000;

function configDefaults() {
  return {
    runtimeApps: [],
    waitForApps: false,
    requireApps: false,
  };
}

function allowedCommands() {
  const raw = process.env.RUNLABQA_RUNTIME_APP_COMMANDS;
  const list = raw && raw.trim()
    ? raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_COMMANDS;
  return list.length ? list : DEFAULT_ALLOWED_COMMANDS;
}

function allowedRoots(projectPath) {
  const raw = process.env.RUNLABQA_RUNTIME_APP_ROOTS;
  if (raw && raw.trim()) {
    return raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
  }
  if (projectPath && String(projectPath).trim()) {
    return [path.resolve(path.dirname(String(projectPath)))];
  }
  return [os.homedir()];
}

function normalizeHealthUrl(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return { error: 'healthUrl requerida' };
  let url;
  try {
    url = new URL(input);
  } catch {
    return { error: 'healthUrl inválida; debe ser una URL HTTP(S) absoluta' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'healthUrl inválida; sólo se permiten esquemas http y https' };
  }
  if (url.username || url.password) {
    return { error: 'healthUrl inválida; no se permiten credenciales en la URL' };
  }
  if (!url.hostname) return { error: 'healthUrl inválida; falta el host' };
  const pathname = url.pathname && url.pathname !== '/' ? url.pathname.replace(/\/+$/, '') : '';
  return {
    value: `${url.protocol}//${url.host}${pathname}`,
    scheme: url.protocol === 'https:' ? 'https' : 'http',
    host: url.hostname.toLowerCase(),
    port: url.port || (url.protocol === 'https:' ? '443' : '80'),
  };
}

function normalizeCwd(value, options = {}) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return { error: 'cwd requerido' };
  if (input.includes('..')) return { error: 'cwd no puede contener traversal (..)' };
  const resolved = path.resolve(input);
  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    return { error: 'cwd no existe o no se puede resolver' };
  }
  if (!stats.isDirectory()) return { error: 'cwd no es un directorio' };
  const roots = allowedRoots(options.projectPath);
  if (roots.length && !roots.some((root) => resolved === root || resolved.startsWith(root + path.sep))) {
    return { error: 'cwd fuera de las rutas permitidas' };
  }
  return { value: resolved };
}

function normalizeCommand(value, field = 'startCommand') {
  if (!Array.isArray(value) || value.length === 0) {
    return { error: `${field} debe ser un array argv no vacío` };
  }
  try {
    const parts = value.map((part) => {
      if (typeof part !== 'string' || !part.trim()) {
        throw new Error(`${field} contiene argumentos inválidos`);
      }
      const arg = part.trim();
      if (SHELL_META_RE.test(arg)) throw new Error(`${field} contiene metacaracteres de shell`);
      if (SECRET_ARG_RE.test(arg)) throw new Error(`${field} contiene un secreto`);
      if (arg.split(/[\\/]+/).includes('..')) throw new Error(`${field} contiene traversal (..)`);
      return arg;
    });
    const cmd = path.basename(parts[0]);
    if (!allowedCommands().includes(cmd)) {
      throw new Error(`${field} usa un comando no permitido: ${cmd}`);
    }
    return { value: parts };
  } catch (e) {
    return { error: e.message };
  }
}

function normalizeRuntimeApp(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'entrada de aplicación inválida' };
  }
  const id = String(raw.id || '').trim();
  if (!APP_ID_RE.test(id)) return { id, error: 'id inválido' };

  try {
    const health = normalizeHealthUrl(raw.healthUrl);
    if (health.error) return { id, error: health.error };
    const cwd = normalizeCwd(raw.cwd, options);
    if (cwd.error) return { id, error: cwd.error };
    const start = normalizeCommand(raw.startCommand, 'startCommand');
    if (start.error) return { id, error: start.error };
    const stop = raw.stopCommand === undefined || raw.stopCommand === null
      ? { value: null }
      : normalizeCommand(raw.stopCommand, 'stopCommand');
    if (stop.error) return { id, error: stop.error };

    const healthExpected = HEALTH_EXPECTED.includes(raw.healthExpected)
      ? raw.healthExpected
      : 'http';
    let startTimeoutMs = Number(raw.startTimeoutMs);
    if (!Number.isFinite(startTimeoutMs)) startTimeoutMs = DEFAULT_START_TIMEOUT_MS;
    startTimeoutMs = Math.min(
      MAX_START_TIMEOUT_MS,
      Math.max(MIN_START_TIMEOUT_MS, Math.floor(startTimeoutMs))
    );

    return {
      id,
      name: String(raw.name || id).trim().slice(0, 120) || id,
      cwd: cwd.value,
      healthUrl: health.value,
      healthScheme: health.scheme,
      healthHost: health.host,
      healthPort: health.port,
      startCommand: start.value,
      stopCommand: stop.value,
      autoStart: raw.autoStart === true,
      healthExpected,
      startTimeoutMs,
    };
  } catch (e) {
    return { id, error: e.message };
  }
}

function normalizeRuntimeApps(value, options = {}) {
  const apps = [];
  const errors = [];
  if (value === undefined || value === null) return { apps, errors };
  if (!Array.isArray(value)) {
    return { apps, errors: [{ id: '', error: 'runtimeApps debe ser un array' }] };
  }
  const seen = new Set();
  for (const raw of value) {
    const result = normalizeRuntimeApp(raw, options);
    if (result.error) {
      errors.push({ id: result.id || '', error: result.error });
      continue;
    }
    if (seen.has(result.id)) {
      errors.push({ id: result.id, error: 'id duplicado' });
      continue;
    }
    seen.add(result.id);
    apps.push(result);
  }
  return { apps, errors };
}

function normalizeRuntimeOptions(raw = {}) {
  return {
    waitForApps: raw.waitForApps === true,
    requireApps: raw.requireApps === true,
  };
}

function isProductionAutoStartAllowed() {
  if (process.env.NODE_ENV !== 'production') return true;
  return process.env.RUNLABQA_RUNTIME_ALLOW_PRODUCTION_AUTO_START === 'true';
}

function redactSecrets(text) {
  let out = String(text === undefined || text === null ? '' : text);
  const values = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (!SECRET_ENV_RE.test(key) || !value || String(value).length < 3) continue;
    values.push(String(value));
  }
  for (const secret of values.sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('***');
  }
  return out
    .replace(/((?:token|password|secret|credential|api[_-]?key|authorization|cookie)\s*=\s*)[^\s;&|,)]+/gi, '$1***');
}

module.exports = {
  APP_ID_RE,
  HEALTH_EXPECTED,
  DEFAULT_START_TIMEOUT_MS,
  configDefaults,
  allowedCommands,
  allowedRoots,
  normalizeHealthUrl,
  normalizeCwd,
  normalizeCommand,
  normalizeRuntimeApp,
  normalizeRuntimeApps,
  normalizeRuntimeOptions,
  isProductionAutoStartAllowed,
  redactSecrets,
};
