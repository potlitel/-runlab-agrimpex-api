// Bitácora persistida de eventos del sistema (actualizaciones del dashboard).
//
// Los eventos `system:update` se guardan como JSON Lines bajo
// `<RUNLABQA_DATA_DIR>/logs/system-update.jsonl`, de modo que sobreviven a
// recargas del navegador y reinicios de la API. El archivo se mantiene acotado:
// se truncan los mensajes largos y se conservan las últimas MAX_ENTRIES.

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const MAX_ENTRIES = 500;
const MAX_MESSAGE_LENGTH = 4000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

function dataDir() {
  return process.env.RUNLABQA_DATA_DIR || path.join(__dirname, '..');
}

function logDir() {
  return path.join(dataDir(), 'logs');
}

function logFile() {
  return path.join(logDir(), 'system-update.jsonl');
}

function clampLimit(value) {
  const n = Number.isFinite(value) ? Math.trunc(value) : DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

function normalizeMessage(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_MESSAGE_LENGTH) : '';
}

// Normaliza una entrada nueva. Genera `id` si no viene, para que el mismo
// identificador viaje por socket y por el historial (dedupe en la UI).
function createEntry(input) {
  if (!input || typeof input !== 'object') return null;
  const message = normalizeMessage(input.message);
  if (!message) return null;
  const at = Number.isFinite(input.at) ? input.at : Date.now();
  const type = typeof input.type === 'string' && input.type ? input.type : 'info';
  const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID();
  return { id, at, message, type };
}

// Normaliza una entrada leída del archivo sin inventar identidad para datos
// antiguos o incompletos.
function normalizeStored(value) {
  if (!value || typeof value !== 'object') return null;
  const message = normalizeMessage(value.message);
  if (!message) return null;
  const entry = {
    at: Number.isFinite(value.at) ? value.at : 0,
    message,
  };
  if (typeof value.id === 'string' && value.id) entry.id = value.id;
  if (typeof value.type === 'string' && value.type) entry.type = value.type;
  return entry;
}

async function readEntries() {
  let raw;
  try {
    raw = await fsp.readFile(logFile(), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = normalizeStored(JSON.parse(trimmed));
      if (entry) entries.push(entry);
    } catch {
      // Línea corrupta (proceso terminado a mitad de escritura): se ignora.
    }
  }
  return entries;
}

async function writeEntries(entries) {
  await fsp.mkdir(logDir(), { recursive: true });
  const tmp = `${logFile()}.${process.pid}.${Date.now()}.tmp`;
  const body = entries.length
    ? `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
    : '';
  await fsp.writeFile(tmp, body, 'utf8');
  await fsp.rename(tmp, logFile());
}

// Serializa escrituras y compactaciones para no intercalar líneas entre
// eventos concurrentes.
let queue = Promise.resolve();

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

async function append(input) {
  const entry = createEntry(input);
  if (!entry) return null;

  return enqueue(async () => {
    const existing = await readEntries();
    if (entry.id && existing.some((current) => current.id === entry.id)) {
      return existing.find((current) => current.id === entry.id);
    }

    await fsp.mkdir(logDir(), { recursive: true });
    await fsp.appendFile(logFile(), `${JSON.stringify(entry)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const all = [...existing, entry];
    if (all.length > MAX_ENTRIES) {
      await writeEntries(all.slice(-MAX_ENTRIES));
    }
    return entry;
  });
}

async function list(limit = DEFAULT_LIMIT) {
  const entries = await readEntries();
  const safeLimit = clampLimit(limit);
  return {
    entries: entries.slice(-safeLimit),
    total: entries.length,
    available: true,
  };
}

// Limpieza idempotente: si el archivo no existe, borra cero eventos.
async function clear() {
  return enqueue(async () => {
    const entries = await readEntries();
    try {
      await fsp.unlink(logFile());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { success: true, cleared: entries.length };
  });
}

module.exports = {
  MAX_ENTRIES,
  MAX_MESSAGE_LENGTH,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  logDir,
  logFile,
  createEntry,
  append,
  list,
  clear,
};
