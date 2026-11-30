const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');
const pm = require('./profileManager');
const { AppRuntimeMonitor } = require('./appRuntimeMonitor');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlab-monitor-socket-'));
process.env.RUNLABQA_DATA_DIR = root;
process.env.RUNLABQA_RUNTIME_APP_ROOTS = root;

after(() => fs.rmSync(root, { recursive: true, force: true }));

function makeProfile(id) {
  const profile = pm.createProfile(id);
  fs.writeFileSync(pm.profilePaths(profile.id).config, JSON.stringify({
    projectPath: path.join(root, 'kit'),
    runtimeApps: [{
      id: 'backoffice',
      name: 'Backoffice',
      cwd: root,
      healthUrl: 'https://localhost:5000',
      startCommand: ['make', 'serve'],
    }],
  }));
  return profile;
}

function once(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout esperando ${event}`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

test('runtime:apps-status llega a profile:<id>, equivale a GET y respeta el cambio de perfil', async () => {
  const first = makeProfile('sala-uno');
  const second = makeProfile('sala-dos');
  const httpServer = http.createServer();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const ioServer = new Server(httpServer);
  ioServer.on('connection', (socket) => {
    // Mismo contrato que server.js: el cliente elige la sala del perfil.
    socket.on('profile:join', (id) => { if (id) socket.join(`profile:${id}`); });
    socket.on('profile:leave', (id) => { if (id) socket.leave(`profile:${id}`); });
  });

  const monitor = new AppRuntimeMonitor({
    checkApp: async (app) => ({ status: 'running', checkedAt: new Date().toISOString(), app: app.id }),
  });
  monitor.io = ioServer;
  const client = connectClient(`http://127.0.0.1:${httpServer.address().port}`, {
    transports: ['websocket'],
  });
  try {
    await once(client, 'connect');
    client.emit('profile:join', first.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const eventPromise = once(client, 'runtime:apps-status');
    await monitor.check(first.id);
    const event = await eventPromise;
    assert.strictEqual(event.profileId, first.id);
    const snapshot = monitor.snapshot(first.id);
    assert.deepStrictEqual(event.apps.map((a) => a.status), snapshot.apps.map((a) => a.status));
    assert.strictEqual(event.allRunning, snapshot.allRunning);

    client.emit('profile:leave', first.id);
    client.emit('profile:join', second.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    let receivedStale = false;
    const staleHandler = (payload) => { if (payload.profileId === first.id) receivedStale = true; };
    client.on('runtime:apps-status', staleHandler);
    await monitor.check(first.id);
    const eventPromise2 = once(client, 'runtime:apps-status');
    await monitor.check(second.id);
    const secondEvent = await eventPromise2;
    client.off('runtime:apps-status', staleHandler);
    assert.strictEqual(receivedStale, false);
    assert.strictEqual(secondEvent.profileId, second.id);
  } finally {
    monitor.close();
    client.close();
    await new Promise((resolve) => ioServer.close(resolve));
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
