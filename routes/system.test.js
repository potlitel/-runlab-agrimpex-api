const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const router = require('./system');
const systemUpdateLog = require('../services/systemUpdateLog');

function request(server, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { ...server.address(), method, path: urlPath, headers },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null });
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function withServer(fn) {
  const app = express();
  app.set('io', { emit() {} });
  app.use('/api/system', router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await fn(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-route-'));
  const originalDataDir = process.env.RUNLABQA_DATA_DIR;
  const originalToken = process.env.UPDATE_TOKEN;
  process.env.RUNLABQA_DATA_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (originalDataDir === undefined) delete process.env.RUNLABQA_DATA_DIR;
    else process.env.RUNLABQA_DATA_DIR = originalDataDir;
    if (originalToken === undefined) delete process.env.UPDATE_TOKEN;
    else process.env.UPDATE_TOKEN = originalToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withEnv(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('GET /api/system/update-log devuelve las entradas más recientes', async () => {
  await withTempDir(async () => {
    await systemUpdateLog.append({ message: 'primero', at: 1 });
    await systemUpdateLog.append({ message: 'segundo', at: 2 });
    await systemUpdateLog.append({ message: 'tercero', at: 3 });

    await withServer(async (server) => {
      const res = await request(server, 'GET', '/api/system/update-log?limit=2');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.available, true);
      assert.strictEqual(res.body.total, 3);
      assert.deepStrictEqual(res.body.entries.map((entry) => entry.message), [
        'segundo',
        'tercero',
      ]);
    });
  });
});

test('GET /api/system/update-log tolera un límite inválido', async () => {
  await withTempDir(async () => {
    await systemUpdateLog.append({ message: 'uno', at: 1 });

    await withServer(async (server) => {
      const res = await request(server, 'GET', '/api/system/update-log?limit=abc');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.entries.length, 1);
    });
  });
});

test('DELETE /api/system/update-log responde 503 sin UPDATE_TOKEN y conserva la bitácora', async () => {
  await withTempDir(async () => {
    delete process.env.UPDATE_TOKEN;
    await systemUpdateLog.append({ message: 'evento', at: 1 });

    await withServer(async (server) => {
      const res = await request(server, 'DELETE', '/api/system/update-log');
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.disabled, true);
      assert.strictEqual((await systemUpdateLog.list()).total, 1);
    });
  });
});

test('DELETE /api/system/update-log responde 401 con token inválido y conserva la bitácora', async () => {
  await withTempDir(async () => {
    process.env.UPDATE_TOKEN = 'secreto';
    await systemUpdateLog.append({ message: 'evento', at: 1 });

    await withServer(async (server) => {
      const res = await request(server, 'DELETE', '/api/system/update-log', {
        'x-update-token': 'incorrecto',
      });
      assert.strictEqual(res.status, 401);
      assert.strictEqual((await systemUpdateLog.list()).total, 1);
    });
  });
});

test('DELETE /api/system/update-log limpia la bitácora con el token correcto', async () => {
  await withTempDir(async () => {
    process.env.UPDATE_TOKEN = 'secreto';
    await systemUpdateLog.append({ message: 'uno', at: 1 });
    await systemUpdateLog.append({ message: 'dos', at: 2 });

    await withServer(async (server) => {
      const res = await request(server, 'DELETE', '/api/system/update-log', {
        'x-update-token': 'secreto',
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body, { success: true, cleared: 2 });
      assert.deepStrictEqual(await systemUpdateLog.list(), {
        entries: [],
        total: 0,
        available: true,
      });
    });
  });
});

test('GET /api/system/updates en modo imagen no consulta git y reporta el despliegue', async () => {
  await withTempDir(async () => {
    await withEnv(
      { UPDATE_TOKEN: 'secreto', RUNLABQA_DEPLOYMENT_MODE: 'image' },
      async () => {
        await withServer(async (server) => {
          const res = await request(server, 'GET', '/api/system/updates');
          assert.strictEqual(res.status, 200);
          assert.deepStrictEqual(res.body.repos, []);
          assert.strictEqual(res.body.enabled, true);
          assert.strictEqual(res.body.deployment.mode, 'image');
          assert.strictEqual(res.body.deployment.canUpdate, false);
          assert.match(res.body.deployment.reason, /imagen Docker/);
          assert.strictEqual(
            res.body.deployment.updateCommand,
            'docker compose up -d --build'
          );
        });
      }
    );
  });
});

test('POST /api/system/update en modo imagen responde 403 sin ejecutar git', async () => {
  await withTempDir(async () => {
    await withEnv(
      { UPDATE_TOKEN: 'secreto', RUNLABQA_DEPLOYMENT_MODE: 'image' },
      async () => {
        await withServer(async (server) => {
          const res = await request(server, 'POST', '/api/system/update', {
            'x-update-token': 'secreto',
          });
          assert.strictEqual(res.status, 403);
          assert.strictEqual(res.body.disabled, true);
          assert.strictEqual(res.body.deployment.mode, 'image');
          assert.match(res.body.error, /imagen Docker/);
        });
      }
    );
  });
});

test('POST /api/system/update en producción sin opt-in responde 403', async () => {
  await withTempDir(async () => {
    await withEnv(
      {
        UPDATE_TOKEN: 'secreto',
        RUNLABQA_DEPLOYMENT_MODE: 'git',
        NODE_ENV: 'production',
        RUNLABQA_ALLOW_SELF_UPDATE: undefined,
      },
      async () => {
        await withServer(async (server) => {
          const res = await request(server, 'POST', '/api/system/update', {
            'x-update-token': 'secreto',
          });
          assert.strictEqual(res.status, 403);
          assert.strictEqual(res.body.deployment.mode, 'git');
          assert.strictEqual(res.body.deployment.environment, 'production');
          assert.strictEqual(res.body.deployment.canUpdate, false);
          assert.match(res.body.error, /RUNLABQA_ALLOW_SELF_UPDATE/);
        });
      }
    );
  });
});
