const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const manager = require('../services/notificationManager');

function profile(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `notif-${id}-`));
  const paths = { id, dir, notifications: path.join(dir, 'notifications.json') };
  return paths;
}

function server(profiles) {
  delete require.cache[require.resolve('./notifications')];
  const app = express();
  app.use(express.json());
  // Simula resolveProfile: el perfil se elige con X-Profile-Id.
  app.use((req, res, next) => {
    const id = req.headers['x-profile-id'];
    if (!id || !profiles[id]) {
      return res.status(400).json({ error: 'No hay perfil configurado' });
    }
    req.profile = profiles[id];
    next();
  });
  app.use('/api/notifications', require('./notifications'));
  return app.listen(0);
}

function req(srv, method, routePath, profileId) {
  const { port } = srv.address();
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        port,
        method,
        path: routePath,
        headers: profileId ? { 'X-Profile-Id': profileId } : {},
      },
      (res) => {
        let buf = '';
        res.on('data', (d) => { buf += d; });
        res.on('end', () => resolve({ status: res.statusCode, body: buf ? JSON.parse(buf) : null }));
      }
    );
    request.on('error', reject);
    request.end();
  });
}

test('GET /api/notifications devuelve lista vacía y contadores en cero', async () => {
  const a = profile('a');
  const srv = server({ a });
  try {
    const res = await req(srv, 'GET', '/api/notifications', 'a');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, { notifications: [], unreadCount: 0, total: 0 });
  } finally {
    srv.close();
  }
});

test('GET /api/notifications ordena por fecha y cuenta no leídas', async () => {
  const a = profile('a');
  manager.create(a, { id: 'old', title: 'Viejo', createdAt: '2026-01-01T00:00:00.000Z' });
  manager.create(a, { id: 'new', title: 'Nuevo', createdAt: '2026-01-02T00:00:00.000Z' });
  const srv = server({ a });
  try {
    const res = await req(srv, 'GET', '/api/notifications', 'a');
    assert.deepStrictEqual(res.body.notifications.map((n) => n.id), ['new', 'old']);
    assert.strictEqual(res.body.unreadCount, 2);
    assert.strictEqual(res.body.total, 2);
  } finally {
    srv.close();
  }
});

test('PATCH /:id/read marca una notificación y es idempotente', async () => {
  const a = profile('a');
  manager.create(a, { id: 'n-1', title: 'Aviso' });
  const srv = server({ a });
  try {
    const first = await req(srv, 'PATCH', '/api/notifications/n-1/read', 'a');
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.body.notification.read, true);

    const again = await req(srv, 'PATCH', '/api/notifications/n-1/read', 'a');
    assert.strictEqual(again.status, 200);
    assert.strictEqual(again.body.notification.read, true);

    const list = await req(srv, 'GET', '/api/notifications', 'a');
    assert.strictEqual(list.body.unreadCount, 0);
  } finally {
    srv.close();
  }
});

test('PATCH /:id/read responde 404 para ids inexistentes', async () => {
  const a = profile('a');
  const srv = server({ a });
  try {
    const res = await req(srv, 'PATCH', '/api/notifications/no-existe/read', 'a');
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.error, 'Notificación no encontrada');
  } finally {
    srv.close();
  }
});

test('POST /read-all marca todas y deja el contador en cero', async () => {
  const a = profile('a');
  manager.create(a, { id: 'n-1', title: 'Uno' });
  manager.create(a, { id: 'n-2', title: 'Dos' });
  const srv = server({ a });
  try {
    const res = await req(srv, 'POST', '/api/notifications/read-all', 'a');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, { updated: 2, unreadCount: 0 });

    const list = await req(srv, 'GET', '/api/notifications', 'a');
    assert.strictEqual(list.body.unreadCount, 0);
  } finally {
    srv.close();
  }
});

test('aislamiento: cada perfil lee y marca solo sus notificaciones', async () => {
  const a = profile('a');
  const b = profile('b');
  manager.create(a, { id: 'a-1', title: 'De A' });
  manager.create(b, { id: 'b-1', title: 'De B' });
  const srv = server({ a, b });
  try {
    const listA = await req(srv, 'GET', '/api/notifications', 'a');
    assert.deepStrictEqual(listA.body.notifications.map((n) => n.id), ['a-1']);

    const listB = await req(srv, 'GET', '/api/notifications', 'b');
    assert.deepStrictEqual(listB.body.notifications.map((n) => n.id), ['b-1']);

    // Marcar la notificación de B usando el perfil A no debe tocarla.
    const cross = await req(srv, 'PATCH', '/api/notifications/b-1/read', 'a');
    assert.strictEqual(cross.status, 404);
    assert.strictEqual(manager.list(b)[0].read, false);
  } finally {
    srv.close();
  }
});

test('sin perfil resuelto responde 400 antes del router', async () => {
  const a = profile('a');
  const srv = server({ a });
  try {
    const res = await req(srv, 'GET', '/api/notifications');
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'No hay perfil configurado');
  } finally {
    srv.close();
  }
});
