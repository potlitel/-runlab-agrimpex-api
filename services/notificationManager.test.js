const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const manager = require('./notificationManager');

function profile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-'));
  return { id: 'perfil-1', dir, notifications: path.join(dir, 'notifications.json') };
}

test('list devuelve lista vacía si el archivo no existe', () => {
  const paths = profile();
  assert.deepStrictEqual(manager.list(paths), []);
  assert.strictEqual(fs.existsSync(paths.notifications), false);
});

test('list tolera JSON corrupto sin lanzar', () => {
  const paths = profile();
  fs.writeFileSync(paths.notifications, '{ roto');
  assert.deepStrictEqual(manager.list(paths), []);
  // La siguiente escritura regenera el archivo.
  manager.create(paths, { title: 'Aviso' });
  assert.strictEqual(manager.list(paths).length, 1);
});

test('create guarda no leída y ordena por fecha descendente', () => {
  const paths = profile();
  const first = manager.create(paths, {
    id: 'n-1',
    title: 'Primero',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const second = manager.create(paths, {
    id: 'n-2',
    title: 'Segundo',
    severity: 'warning',
    createdAt: '2026-01-02T00:00:00.000Z',
  });

  assert.strictEqual(first.read, false);
  assert.strictEqual(second.severity, 'warning');
  assert.deepStrictEqual(manager.list(paths).map((n) => n.id), ['n-2', 'n-1']);
  assert.strictEqual(manager.unreadCount(manager.list(paths)), 2);
});

test('create exige título', () => {
  const paths = profile();
  assert.throws(() => manager.create(paths, { title: '   ' }), /título/);
});

test('create elimina las entradas más antiguas al superar el máximo', () => {
  const paths = profile();
  for (let i = 0; i < manager.MAX_ITEMS + 5; i += 1) {
    manager.create(paths, {
      id: `n-${i}`,
      title: `Aviso ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    });
  }
  const items = manager.list(paths);
  assert.strictEqual(items.length, manager.MAX_ITEMS);
  assert.strictEqual(items[0].id, `n-${manager.MAX_ITEMS + 4}`);
  assert.strictEqual(items.some((n) => n.id === 'n-0'), false);
});

test('markRead es idempotente y devuelve null para ids inexistentes', () => {
  const paths = profile();
  manager.create(paths, { id: 'n-1', title: 'Aviso' });

  const read = manager.markRead(paths, 'n-1');
  assert.strictEqual(read.read, true);
  assert.strictEqual(manager.unreadCount(manager.list(paths)), 0);

  const again = manager.markRead(paths, 'n-1');
  assert.strictEqual(again.read, true);
  assert.strictEqual(manager.markRead(paths, 'no-existe'), null);
  assert.strictEqual(manager.markRead(paths, ''), null);
});

test('markAllRead informa cuántas cambió y deja el contador en cero', () => {
  const paths = profile();
  manager.create(paths, { id: 'a', title: 'A' });
  manager.create(paths, { id: 'b', title: 'B' });

  assert.deepStrictEqual(manager.markAllRead(paths), { updated: 2, unreadCount: 0 });
  assert.deepStrictEqual(manager.markAllRead(paths), { updated: 0, unreadCount: 0 });
  assert.strictEqual(manager.unreadCount(manager.list(paths)), 0);
});

test('createAndEmit solo emite a la sala del perfil destinatario', () => {
  const paths = profile();
  const emitted = [];
  const io = {
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };

  const notification = manager.createAndEmit(io, paths, { title: 'Documento nuevo' });

  assert.strictEqual(emitted.length, 1);
  assert.strictEqual(emitted[0].room, 'profile:perfil-1');
  assert.strictEqual(emitted[0].event, 'notification:new');
  assert.deepStrictEqual(emitted[0].payload, notification);
  assert.strictEqual(paths.id, 'perfil-1');
});

test('createAndEmit sin io guarda pero no emite', () => {
  const paths = profile();
  const notification = manager.createAndEmit(null, paths, { title: 'Sin socket' });
  assert.strictEqual(notification.title, 'Sin socket');
  assert.strictEqual(manager.list(paths).length, 1);
});

test('normalizeNotificationsConfig aplica defaults y conserva previos', () => {
  assert.deepStrictEqual(manager.normalizeNotificationsConfig(), {
    enabled: false,
    docs: true,
    testFailures: true,
  });

  const previous = { enabled: true, docs: false, testFailures: true };
  assert.deepStrictEqual(
    manager.normalizeNotificationsConfig({ docs: true }, previous),
    { enabled: true, docs: true, testFailures: true }
  );

  assert.deepStrictEqual(
    manager.normalizeNotificationsConfig({ enabled: true, testFailures: false }, null),
    { enabled: true, docs: true, testFailures: false }
  );
});

test('notificationsInputError valida objeto y booleanos', () => {
  assert.strictEqual(manager.notificationsInputError(undefined), null);
  assert.strictEqual(
    manager.notificationsInputError({ enabled: true, docs: false, testFailures: true }),
    null
  );
  assert.deepStrictEqual(manager.notificationsInputError([]), {
    field: 'notifications',
    error: 'notifications debe ser un objeto',
  });
  assert.deepStrictEqual(manager.notificationsInputError({ docs: 'sí' }), {
    field: 'notifications.docs',
    error: 'notifications.docs debe ser booleano',
  });
});
