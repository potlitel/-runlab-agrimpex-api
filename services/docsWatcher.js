// Vigilancia de la documentación Markdown de cada perfil.
//
// Se usa polling (no fs.watch) porque el escaneo ya existe en markdownDocs y
// está acotado; además evita diferencias de plataforma y ráfagas de eventos.
// La primera pasada de cada perfil establece la línea base sin notificar, para
// no avisar de documentación que ya existía al arrancar.

const fs = require('fs');
const pm = require('./profileManager');
const notifications = require('./notificationManager');
const { resolveDocsRoot, scanMarkdownRoot } = require('./markdownDocs');

const DEFAULT_INTERVAL_MS = 20000;
const MIN_INTERVAL_MS = 5000;

let timer = null;
let activeIo = null;
// profileId -> Map(relativePath -> mtimeMs)
const baselines = new Map();

function intervalMs() {
  const raw = Number(process.env.RUNLABQA_DOCS_WATCH_INTERVAL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, Math.floor(raw));
}

function readConfig(configPath) {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf-8')) || {};
  } catch {
    return {};
  }
}

function snapshotFor(profilePaths) {
  const cfg = readConfig(profilePaths.config);
  const config = notifications.normalizeNotificationsConfig(cfg.notifications);
  if (!config.enabled || !config.docs) return null;

  const rootInfo = resolveDocsRoot({
    projectPath: cfg.projectPath,
    docsPath: cfg.docsPath,
  });
  if (rootInfo.error || !rootInfo.root || !rootInfo.exists || !rootInfo.isDirectory) {
    return null;
  }

  const scanned = scanMarkdownRoot(rootInfo.root, { origin: 'docs' });
  if (scanned.unreadable) return null;

  const map = new Map();
  for (const file of scanned.files) {
    map.set(file.relativePath, file.mtimeMs);
  }
  return { map, files: scanned.files };
}

function docsNotification(file) {
  return {
    type: 'docs_new',
    severity: 'info',
    title: `Nuevo documento: ${file.name}`,
    body: file.relativePath,
    data: { path: file.relativePath, name: file.name },
  };
}

function watchProfile(io, profilePaths) {
  const snapshot = snapshotFor(profilePaths);
  if (!snapshot) {
    baselines.delete(profilePaths.id);
    return [];
  }

  const previous = baselines.get(profilePaths.id);
  baselines.set(profilePaths.id, snapshot.map);
  if (!previous) return [];

  const created = [];
  for (const file of snapshot.files) {
    if (previous.has(file.relativePath)) continue;
    try {
      created.push(
        notifications.createAndEmit(io, profilePaths, docsNotification(file))
      );
    } catch {
      // Un archivo problemático no debe detener el resto del ciclo.
    }
  }
  return created;
}

function runCycle(io = activeIo) {
  let profiles = [];
  try {
    profiles = pm.listProfiles();
  } catch {
    return [];
  }

  const created = [];
  for (const profile of profiles) {
    let profilePaths;
    try {
      profilePaths = pm.resolveProfile(profile.id);
    } catch {
      continue;
    }
    try {
      created.push(...watchProfile(io, profilePaths));
    } catch {
      // Perfil omitido en este ciclo; se reintenta en el siguiente.
    }
  }
  return created;
}

function start(io) {
  activeIo = io || null;
  if (timer) return timer;
  timer = setInterval(() => {
    try {
      runCycle(activeIo);
    } catch {
      // Nunca dejar que un error del ciclo tumbe el proceso.
    }
  }, intervalMs());
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  activeIo = null;
  baselines.clear();
}

function reset() {
  baselines.clear();
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  intervalMs,
  runCycle,
  start,
  stop,
  reset,
};
