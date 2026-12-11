const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVICE_PATH = require.resolve('./systemUpdateLog');

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-log-'));
  const original = process.env.RUNLABQA_DATA_DIR;
  process.env.RUNLABQA_DATA_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (original === undefined) delete process.env.RUNLABQA_DATA_DIR;
    else process.env.RUNLABQA_DATA_DIR = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function freshService() {
  delete require.cache[SERVICE_PATH];
  return require('./systemUpdateLog');
}

test('persiste eventos y los devuelve tras simular un reinicio', async () => {
  await withTempDir(async (dir) => {
    let log = freshService();
    await log.append({ message: 'Inicio', type: 'info', at: 10 });
    await log.append({ message: 'Fin', type: 'success', at: 20 });

    assert.strictEqual(log.logFile(), path.join(dir, 'logs', 'system-update.jsonl'));
    assert.ok(fs.existsSync(log.logFile()));

    log = freshService();
    const result = await log.list();
    assert.strictEqual(result.available, true);
    assert.strictEqual(result.total, 2);
    assert.deepStrictEqual(result.entries.map((e) => e.message), ['Inicio', 'Fin']);
    assert.strictEqual(typeof result.entries[0].id, 'string');
  });
});

test('deduplica por id aunque se anexe dos veces el mismo evento', async () => {
  await withTempDir(async () => {
    const log = freshService();
    const first = await log.append({ id: 'evento-1', message: 'uno', at: 1 });
    const second = await log.append({ id: 'evento-1', message: 'dos', at: 2 });
    const result = await log.list();

    assert.strictEqual(result.total, 1);
    assert.strictEqual(result.entries[0].message, 'uno');
    assert.deepStrictEqual(first, second);
  });
});

test('trunca mensajes largos a 4000 caracteres', async () => {
  await withTempDir(async () => {
    const log = freshService();
    await log.append({ message: 'x'.repeat(5000) });
    const [entry] = (await log.list()).entries;
    assert.strictEqual(entry.message.length, 4000);
  });
});

test('ignora líneas corruptas o sin mensaje al leer', async () => {
  await withTempDir(async () => {
    const log = freshService();
    await log.append({ message: 'válido', at: 1 });
    fs.appendFileSync(log.logFile(), 'esto no es json\n{"at":2}\n', 'utf8');

    const result = await log.list();
    assert.strictEqual(result.total, 1);
    assert.strictEqual(result.entries[0].message, 'válido');
  });
});

test('mantiene como máximo 500 entradas y conserva las más recientes', async () => {
  await withTempDir(async () => {
    const log = freshService();
    for (let i = 0; i < log.MAX_ENTRIES + 5; i += 1) {
      await log.append({ message: `evento-${i}`, at: i });
    }

    const result = await log.list(log.MAX_LIMIT);
    assert.strictEqual(result.total, log.MAX_ENTRIES);
    assert.strictEqual(result.entries.length, log.MAX_ENTRIES);
    assert.strictEqual(result.entries[0].message, 'evento-5');
    assert.strictEqual(result.entries[result.entries.length - 1].message, 'evento-504');
  });
});

test('acota el límite solicitado entre 1 y 500', async () => {
  await withTempDir(async () => {
    const log = freshService();
    await log.append({ message: 'uno', at: 1 });
    await log.append({ message: 'dos', at: 2 });

    assert.strictEqual((await log.list(0)).entries.length, 1);
    assert.strictEqual((await log.list(9999)).entries.length, 2);
  });
});

test('clear borra el archivo y es idempotente', async () => {
  await withTempDir(async (dir) => {
    const log = freshService();
    await log.append({ message: 'uno' });
    await log.append({ message: 'dos' });

    const first = await log.clear();
    assert.deepStrictEqual(first, { success: true, cleared: 2 });
    assert.strictEqual(fs.existsSync(path.join(dir, 'logs', 'system-update.jsonl')), false);
    assert.deepStrictEqual(await log.list(), { entries: [], total: 0, available: true });

    const second = await log.clear();
    assert.deepStrictEqual(second, { success: true, cleared: 0 });
  });
});
