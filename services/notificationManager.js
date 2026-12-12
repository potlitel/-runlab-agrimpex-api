// Notificaciones por perfil persistidas en filesystem (sin base de datos).
//
// Cada perfil guarda `notifications.json` dentro de su directorio. El archivo
// es pequeño y acotado: se conservan como máximo MAX_ITEMS entradas y se
// descartan las más antiguas. Las escrituras son síncronas y atómicas
// (archivo temporal + rename) para no dejar JSON truncado si el proceso cae.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_ITEMS = 200;
const STORE_VERSION = 1;

const DEFAULT_NOTIFICATIONS = Object.freeze({
  enabled: false,
  docs: true,
  testFailures: true,
});
const NOTIFICATION_KEYS = Object.freeze(Object.keys(DEFAULT_NOTIFICATIONS));
const SEVERITIES = new Set(['info', 'warning', 'error']);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function notificationsPath(profilePaths) {
  if (!profilePaths || typeof profilePaths !== 'object') {
    throw new Error('Perfil requerido');
  }
  if (typeof profilePaths.notifications === 'string' && profilePaths.notifications) {
    return profilePaths.notifications;
  }
  if (typeof profilePaths.dir === 'string' && profilePaths.dir) {
    return path.join(profilePaths.dir, 'notifications.json');
  }
  throw new Error('Perfil sin ruta de notificaciones');
}

function profileIdOf(profilePaths) {
  return profilePaths && typeof profilePaths.id === 'string' ? profilePaths.id : null;
}

function normalizeEntry(item) {
  if (!isPlainObject(item)) return null;
  if (typeof item.id !== 'string' || !item.id) return null;
  const createdAt = typeof item.createdAt === 'string' && !Number.isNaN(Date.parse(item.createdAt))
    ? item.createdAt
    : new Date().toISOString();
  return {
    id: item.id,
    type: typeof item.type === 'string' && item.type ? item.type : 'generic',
    severity: SEVERITIES.has(item.severity) ? item.severity : 'info',
    title: typeof item.title === 'string' ? item.title : '',
    body: typeof item.body === 'string' ? item.body : '',
    read: item.read === true,
    createdAt,
    data: isPlainObject(item.data) ? item.data : undefined,
  };
}

function byNewest(a, b) {
  const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (diff !== 0) return diff;
  return String(a.id).localeCompare(String(b.id));
}

function readStore(profilePaths) {
  let raw;
  try {
    raw = fs.readFileSync(notificationsPath(profilePaths), 'utf-8');
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const source = Array.isArray(parsed) ? parsed : parsed && parsed.items;
  if (!Array.isArray(source)) return [];
  return source
    .map(normalizeEntry)
    .filter(Boolean)
    .sort(byNewest)
    .slice(0, MAX_ITEMS);
}

function writeStore(profilePaths, items) {
  const filePath = notificationsPath(profilePaths);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    version: STORE_VERSION,
    items: items.slice(0, MAX_ITEMS),
  };
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, filePath);
}

function list(profilePaths) {
  return readStore(profilePaths);
}

function unreadCount(items) {
  return (Array.isArray(items) ? items : []).filter((item) => !item.read).length;
}

function create(profilePaths, payload = {}) {
  if (!isPlainObject(payload)) throw new Error('Notificación inválida');
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  if (!title) throw new Error('La notificación requiere título');
  const createdAt = typeof payload.createdAt === 'string' && !Number.isNaN(Date.parse(payload.createdAt))
    ? new Date(payload.createdAt).toISOString()
    : new Date().toISOString();
  const entry = {
    id: typeof payload.id === 'string' && payload.id ? payload.id : crypto.randomUUID(),
    type: typeof payload.type === 'string' && payload.type ? payload.type : 'generic',
    severity: SEVERITIES.has(payload.severity) ? payload.severity : 'info',
    title,
    body: typeof payload.body === 'string' ? payload.body : '',
    read: false,
    createdAt,
    ...(isPlainObject(payload.data) ? { data: payload.data } : {}),
  };
  const items = [entry, ...readStore(profilePaths)].slice(0, MAX_ITEMS);
  writeStore(profilePaths, items);
  return entry;
}

function emitNew(io, profilePaths, notification) {
  const id = profileIdOf(profilePaths);
  if (!io || !id || typeof io.to !== 'function') return;
  io.to(`profile:${id}`).emit('notification:new', notification);
}

// Guarda la notificación y la emite a la sala del perfil en un único punto.
function createAndEmit(io, profilePaths, payload) {
  const notification = create(profilePaths, payload);
  emitNew(io, profilePaths, notification);
  return notification;
}

function markRead(profilePaths, id) {
  if (typeof id !== 'string' || !id) return null;
  const items = readStore(profilePaths);
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return null;
  if (!items[index].read) {
    items[index] = { ...items[index], read: true };
    writeStore(profilePaths, items);
  }
  return items[index];
}

function markAllRead(profilePaths) {
  const items = readStore(profilePaths);
  const pending = items.filter((item) => !item.read);
  if (pending.length === 0) return { updated: 0, unreadCount: 0 };
  const next = items.map((item) => (item.read ? item : { ...item, read: true }));
  writeStore(profilePaths, next);
  return { updated: pending.length, unreadCount: 0 };
}

function normalizeNotificationsConfig(value, previous) {
  const base = { ...DEFAULT_NOTIFICATIONS };
  if (isPlainObject(previous)) {
    for (const key of NOTIFICATION_KEYS) {
      if (typeof previous[key] === 'boolean') base[key] = previous[key];
    }
  }
  if (isPlainObject(value)) {
    for (const key of NOTIFICATION_KEYS) {
      if (typeof value[key] === 'boolean') base[key] = value[key];
    }
  }
  return base;
}

function notificationsInputError(value) {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    return { field: 'notifications', error: 'notifications debe ser un objeto' };
  }
  for (const key of NOTIFICATION_KEYS) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      return { field: `notifications.${key}`, error: `notifications.${key} debe ser booleano` };
    }
  }
  return null;
}

module.exports = {
  MAX_ITEMS,
  DEFAULT_NOTIFICATIONS,
  notificationsPath,
  list,
  unreadCount,
  create,
  createAndEmit,
  emitNew,
  markRead,
  markAllRead,
  normalizeNotificationsConfig,
  notificationsInputError,
};
