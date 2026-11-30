// Worker independiente de readiness para aplicaciones bajo prueba.
// No está acoplado al scheduler: tiene su propio intervalo y su propio mapa
// por perfil/app. Nunca arranca nada por defecto y nunca toca procesos ajenos.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const pm = require('./profileManager');
const { checkApp } = require('./appRuntimeHealth');
const {
  normalizeRuntimeApps,
  normalizeRuntimeOptions,
  isProductionAutoStartAllowed,
  redactSecrets,
} = require('./runtimeAppConfig');

const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_CHECK_TIMEOUT_MS = 2000;
const DEFAULT_BACKOFF_MS = 10000;
const MAX_BACKOFF_MS = 60000;
const START_POLL_MS = 500;
const STOP_GRACE_MS = 3000;

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localWorkstationId() {
  return process.env.RUNLABQA_WORKSTATION_ID || os.hostname();
}

function configKey(app) {
  return JSON.stringify([
    app.id, app.name, app.cwd, app.healthUrl, app.startCommand, app.stopCommand,
    app.autoStart, app.healthExpected, app.startTimeoutMs,
  ]);
}

class AppRuntimeMonitor {
  constructor(options = {}) {
    this.io = null;
    this.timer = null;
    this.profiles = new Map();
    this.intervalMs = options.intervalMs || envNumber('RUNLABQA_RUNTIME_APPS_INTERVAL_MS', DEFAULT_INTERVAL_MS);
    this.checkTimeoutMs = options.checkTimeoutMs || envNumber('RUNLABQA_RUNTIME_APPS_TIMEOUT_MS', DEFAULT_CHECK_TIMEOUT_MS);
    this.backoffMs = options.backoffMs || envNumber('RUNLABQA_RUNTIME_APPS_BACKOFF_MS', DEFAULT_BACKOFF_MS);
    this.checkApp = options.checkApp || checkApp;
  }

  // ── Configuración y estado ────────────────────────────────────────────
  _readProfile(profileId) {
    const paths = pm.profilePaths(profileId);
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(paths.config, 'utf-8')) || {};
    } catch {
      config = {};
    }
    return {
      paths,
      config,
      options: normalizeRuntimeOptions(config),
      ...normalizeRuntimeApps(config.runtimeApps, { projectPath: config.projectPath }),
    };
  }

  _isRemote(config) {
    const id = String(config.workstationId || '').trim();
    return !!id && id !== localWorkstationId();
  }

  syncProfile(profileId) {
    if (!profileId) return { apps: new Map(), errors: [], config: {}, paths: null, options: {} };
    const loaded = this._readProfile(profileId);
    let profile = this.profiles.get(profileId);
    if (!profile) {
      profile = { apps: new Map(), lastSnapshot: null };
      this.profiles.set(profileId, profile);
    }

    const remote = this._isRemote(loaded.config);
    const seen = new Set();
    for (const app of loaded.apps) {
      seen.add(app.id);
      const previous = profile.apps.get(app.id);
      const state = previous && previous.configKey === configKey(app)
        ? previous
        : this._newState(app, remote);
      state.app = app;
      state.configKey = configKey(app);
      state.name = app.name;
      state.healthUrl = app.healthUrl;
      state.source = remote ? 'remote-agent' : 'profile';
      if (remote) {
        state.status = 'unknown';
        state.lastError = '工作站 remota sin visibilidad de la aplicación';
      }
      profile.apps.set(app.id, state);
    }
    for (const [id, state] of profile.apps) {
      if (seen.has(id)) continue;
      this._cleanupState(state);
      profile.apps.delete(id);
    }
    for (const error of loaded.errors) {
      const id = error.id || `config-error-${loaded.errors.indexOf(error)}`;
      if (profile.apps.has(id)) continue;
      profile.apps.set(id, {
        id,
        name: id,
        app: null,
        configKey: `error:${error.error}`,
        healthUrl: '',
        status: 'not-configured',
        checkedAt: null,
        lastRunningAt: null,
        lastError: error.error,
        managed: false,
        pid: null,
        source: 'config-error',
        failureCount: 0,
        nextCheckAt: 0,
        nextStartAt: 0,
        runningCheck: null,
        starting: false,
        startPromise: null,
        startCancelled: false,
        child: null,
        logStream: null,
        abort: null,
      });
    }
    profile.config = loaded.config;
    profile.paths = loaded.paths;
    profile.options = loaded.options;
    profile.remote = remote;
    return profile;
  }

  _newState(app, remote) {
    return {
      id: app.id,
      name: app.name,
      app,
      configKey: configKey(app),
      healthUrl: app.healthUrl,
      status: remote ? 'unknown' : 'not-configured',
      checkedAt: null,
      lastRunningAt: null,
      lastError: remote ? '工作站 remota sin visibilidad de la aplicación' : null,
      managed: false,
      pid: null,
      source: remote ? 'remote-agent' : 'profile',
      failureCount: 0,
      nextCheckAt: 0,
      nextStartAt: 0,
      runningCheck: null,
      starting: false,
      startPromise: null,
      startCancelled: false,
      child: null,
      logStream: null,
      abort: null,
    };
  }

  _publicApp(state) {
    return {
      id: state.id,
      name: state.name,
      healthUrl: redactSecrets(state.healthUrl || ''),
      status: state.status,
      ...(state.checkedAt ? { checkedAt: state.checkedAt } : {}),
      lastRunningAt: state.lastRunningAt || null,
      ...(state.lastError ? { lastError: redactSecrets(state.lastError) } : {}),
      managed: !!state.managed,
      pid: state.pid || null,
      source: state.source,
      ...(state.app ? {
        autoStart: !!state.app.autoStart,
        healthExpected: state.app.healthExpected,
      } : {}),
    };
  }

  snapshot(profileId) {
    const profile = this.syncProfile(profileId);
    const apps = [...profile.apps.values()].map((state) => this._publicApp(state));
    const checkedAt = apps.map((a) => a.checkedAt).filter(Boolean).sort().pop() || null;
    return {
      profileId,
      checkedAt,
      allRunning: apps.length > 0 && apps.every((a) => a.status === 'running'),
      allConfigured: apps.every((a) => a.status !== 'not-configured'),
      apps,
    };
  }

  _snapshotKey(snapshot) {
    return JSON.stringify({
      profileId: snapshot.profileId,
      allRunning: snapshot.allRunning,
      allConfigured: snapshot.allConfigured,
      // `checkedAt` es información de auditoría, no un cambio de estado.
      apps: snapshot.apps.map(({ checkedAt: _ignored, ...app }) => app),
    });
  }

  emit(profileId) {
    if (!this.io || !profileId) return;
    const snapshot = this.snapshot(profileId);
    const profile = this.profiles.get(profileId);
    const key = this._snapshotKey(snapshot);
    if (profile && profile.lastSnapshot === key) return;
    if (profile) profile.lastSnapshot = key;
    this.io.to(`profile:${profileId}`).emit('runtime:apps-status', snapshot);
  }

  // ── Comprobación ──────────────────────────────────────────────────────
  async _checkOne(profileId, state, options = {}) {
    if (state.runningCheck) return state.runningCheck;
    const profile = this.profiles.get(profileId);
    if (!state.app || (profile && profile.remote)) return;

    const controller = new AbortController();
    state.abort = controller;
    const task = (async () => {
      const result = await this.checkApp(state.app, {
        timeoutMs: this.checkTimeoutMs,
        signal: controller.signal,
      });
      state.checkedAt = result.checkedAt;
      if (result.status === 'running') {
        state.status = state.starting ? 'starting' : 'running';
        state.lastRunningAt = result.checkedAt;
        state.lastError = null;
        state.failureCount = 0;
        state.nextCheckAt = Date.now() + this.intervalMs;
      } else if (result.status === 'not-configured') {
        state.status = 'not-configured';
        state.lastError = result.lastError || 'configuración incompleta';
        state.nextCheckAt = Date.now() + this.intervalMs;
      } else {
        if (!state.starting) state.status = 'down';
        state.lastError = result.lastError || 'aplicación no disponible';
        state.failureCount += 1;
        state.nextCheckAt = Date.now() + Math.min(
          this.backoffMs * (2 ** Math.min(state.failureCount - 1, 6)),
          MAX_BACKOFF_MS
        );
      }
      state.abort = null;
      return result;
    })();
    state.runningCheck = task;
    try {
      return await task;
    } finally {
      state.runningCheck = null;
    }
  }

  async check(profileId, appId) {
    const profile = this.syncProfile(profileId);
    const states = appId
      ? [...profile.apps.values()].filter((s) => s.id === appId)
      : [...profile.apps.values()];
    if (!states.length) return null;
    await Promise.allSettled(states.map((state) => this._checkOne(profileId, state, { force: true })));
    this.emit(profileId);
    return this.snapshot(profileId);
  }

  // ── Arranque seguro ───────────────────────────────────────────────────
  _logStream(profileId, state) {
    if (state.logStream) return state.logStream;
    const dir = path.join(pm.profilePaths(profileId).reportsDir, 'runtime-apps');
    fs.mkdirSync(dir, { recursive: true });
    state.logStream = fs.createWriteStream(path.join(dir, `${state.id}.log`), { flags: 'a' });
    return state.logStream;
  }

  _appendLog(profileId, state, line) {
    this._logStream(profileId, state).write(`${redactSecrets(line)}\n`);
  }

  _killChild(state, signal = 'SIGTERM') {
    if (!state.child || !state.child.pid) return;
    try {
      if (process.platform !== 'win32') process.kill(-state.child.pid, signal);
      else state.child.kill(signal);
    } catch {
      try { state.child.kill(signal); } catch {}
    }
  }

  async _stopChild(state) {
    const child = state.child;
    if (!child || !child.pid) return;
    this._killChild(state, 'SIGTERM');
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(STOP_GRACE_MS),
      ]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      this._killChild(state, 'SIGKILL');
    }
    state.child = null;
  }

  async _runStopCommand(profileId, state) {
    if (!state.app || !state.app.stopCommand) return;
    const [cmd, ...args] = state.app.stopCommand;
    await new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: state.app.cwd, shell: false, stdio: 'ignore' });
      child.on('error', () => resolve());
      child.on('exit', () => resolve());
    });
    this._appendLog(profileId, state, `stopCommand ejecutado para ${state.id}`);
  }

  async _waitForHealth(profileId, state, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (state.startCancelled) return false;
      const result = await this.checkApp(state.app, { timeoutMs: this.checkTimeoutMs });
      if (result.status === 'running') {
        state.checkedAt = result.checkedAt;
        state.lastRunningAt = result.checkedAt;
        state.lastError = null;
        state.failureCount = 0;
        state.nextCheckAt = Date.now() + this.intervalMs;
        state.starting = false;
        state.status = 'running';
        // Si el proceso daemonizó y ya no es hijo nuestro, no somos dueños.
        state.managed = !!state.child;
        state.pid = state.managed ? (state.child.pid || null) : null;
        this.emit(profileId);
        return true;
      }
      await delay(START_POLL_MS);
    }
    return false;
  }

  async startApp(profileId, appId, options = {}) {
    const profile = this.syncProfile(profileId);
    const state = profile.apps.get(appId);
    if (!state) return { ok: false, status: 404, reason: 'app-not-found' };
    if (!state.app) {
      return { ok: false, status: 409, reason: 'not-configured', snapshot: this.snapshot(profileId) };
    }
    if (profile.remote && !options.allowRemote) {
      return { ok: false, status: 409, reason: 'remote-workstation', snapshot: this.snapshot(profileId) };
    }
    if (options.autoStart && !isProductionAutoStartAllowed()) {
      return { ok: false, status: 403, reason: 'auto-start-disabled-in-production' };
    }
    if (state.status === 'running') {
      return { ok: false, status: 409, reason: 'already-running', snapshot: this.snapshot(profileId) };
    }
    if (state.starting || state.startPromise) {
      return { ok: false, status: 409, reason: 'start-in-progress', snapshot: this.snapshot(profileId) };
    }
    if (Date.now() < state.nextStartAt) {
      return { ok: false, status: 409, reason: 'start-backoff', snapshot: this.snapshot(profileId) };
    }

    state.starting = true;
    state.startCancelled = false;
    state.status = 'starting';
    state.lastError = null;
    this.emit(profileId);

    const startPromise = (async () => {
      try {
        const [cmd, ...args] = state.app.startCommand;
        const log = this._logStream(profileId, state);
        const child = spawn(cmd, args, {
          cwd: state.app.cwd,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        state.child = child;
        state.managed = !!child.pid;
        state.pid = child.pid || null;
        child.stdout.on('data', (chunk) => this._appendLog(profileId, state, chunk.toString()));
        child.stderr.on('data', (chunk) => this._appendLog(profileId, state, chunk.toString()));
        child.on('error', (error) => {
          this._appendLog(profileId, state, `start falló: ${redactSecrets(error.message)}`);
        });
        child.on('exit', (code, signal) => {
          if (state.child === child) {
            state.child = null;
            // Un commando que daemoniza deja de ser gestionado por RunLab.
            state.managed = false;
            state.pid = null;
          }
          if (!state.starting && state.status !== 'running') {
            state.status = 'down';
            state.lastError = `proceso terminado (${signal || code})`;
            state.nextCheckAt = Date.now() + this.backoffMs;
            this.emit(profileId);
          }
        });
        if (typeof child.unref === 'function') child.unref();
        this.emit(profileId);

        const healthy = await this._waitForHealth(profileId, state, state.app.startTimeoutMs);
        if (!healthy) {
          await this._stopChild(state);
          state.starting = false;
          state.status = 'down';
          state.lastError = 'timeout esperando health tras start';
          state.managed = false;
          state.pid = null;
          state.nextStartAt = Date.now() + this.backoffMs;
          state.nextCheckAt = state.nextStartAt;
          this.emit(profileId);
          return { ok: false, status: 500, reason: 'start-timeout', snapshot: this.snapshot(profileId) };
        }
        return { ok: true, snapshot: this.snapshot(profileId) };
      } catch (error) {
        state.starting = false;
        state.status = 'down';
        state.lastError = redactSecrets(error.message);
        state.managed = false;
        state.pid = null;
        state.nextStartAt = Date.now() + this.backoffMs;
        this.emit(profileId);
        return { ok: false, status: 500, reason: 'start-failed', snapshot: this.snapshot(profileId) };
      } finally {
        state.starting = false;
        state.startPromise = null;
      }
    })();
    state.startPromise = startPromise;
    return startPromise;
  }

  async stopApp(profileId, appId) {
    const profile = this.syncProfile(profileId);
    const state = profile.apps.get(appId);
    if (!state) return { ok: false, status: 404, reason: 'app-not-found' };
    if (!state.managed || !state.child) {
      return { ok: false, status: 409, reason: 'not-managed', snapshot: this.snapshot(profileId) };
    }
    await this._stopChild(state);
    try {
      await this._runStopCommand(profileId, state);
    } catch (error) {
      this._appendLog(profileId, state, `stopCommand falló: ${redactSecrets(error.message)}`);
    }
    state.managed = false;
    state.pid = null;
    state.status = 'down';
    state.lastError = null;
    state.nextCheckAt = Date.now() + this.intervalMs;
    state.nextStartAt = Date.now() + this.backoffMs;
    this.emit(profileId);
    return { ok: true, snapshot: this.snapshot(profileId) };
  }

  async startAll(profileId, options = {}) {
    const profile = this.syncProfile(profileId);
    const results = {};
    for (const id of profile.apps.keys()) {
      const result = await this.startApp(profileId, id, options);
      results[id] = { ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) };
    }
    return { ok: Object.values(results).every((r) => r.ok), results, snapshot: this.snapshot(profileId) };
  }

  async stopAll(profileId) {
    const profile = this.syncProfile(profileId);
    const results = {};
    for (const id of profile.apps.keys()) {
      const result = await this.stopApp(profileId, id);
      results[id] = { ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) };
    }
    return { ok: Object.values(results).every((r) => r.ok), results, snapshot: this.snapshot(profileId) };
  }

  async ensureAppsReady(profileId, options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
    const deadline = Date.now() + timeoutMs;
    if (options.autoStart) {
      const profile = this.syncProfile(profileId);
      for (const state of profile.apps.values()) {
        if (state.status === 'down' && state.app && state.app.autoStart !== false) {
          await this.startApp(profileId, state.id, { autoStart: true });
        }
      }
    }
    while (Date.now() < deadline) {
      await this.check(profileId);
      const snapshot = this.snapshot(profileId);
      if (snapshot.allRunning) return { ok: true, snapshot };
      await delay(250);
    }
    return { ok: false, reason: 'apps-not-ready', snapshot: this.snapshot(profileId) };
  }

  // ── Worker ────────────────────────────────────────────────────────────
  async tick(profileId) {
    const ids = profileId ? [profileId] : pm.listProfiles().map((p) => p.id);
    for (const id of ids) {
      const profile = this.syncProfile(id);
      const states = [...profile.apps.values()];
      await Promise.allSettled(states
        .filter((state) => !state.starting && Date.now() >= state.nextCheckAt)
        .map((state) => this._checkOne(id, state)));
      this.emit(id);
      if (!profile.remote) {
        for (const state of states) {
          if (state.app && state.app.autoStart && state.status === 'down'
              && !state.starting && Date.now() >= state.nextStartAt
              && isProductionAutoStartAllowed()) {
            await this.startApp(id, state.id, { autoStart: true });
          }
        }
      }
    }
  }

  start(io) {
    if (this.timer) return;
    this.io = io || this.io;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.intervalMs);
    this.tick().catch(() => {});
    console.log('[runtime-apps] monitor iniciado');
  }

  _cleanupState(state) {
    if (state.abort) {
      try { state.abort.abort(); } catch {}
    }
    state.startCancelled = true;
    if (state.child) this._killChild(state, 'SIGTERM');
    if (state.logStream) {
      state.logStream.end();
      state.logStream = null;
    }
  }

  close() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const profile of this.profiles.values()) {
      for (const state of profile.apps.values()) this._cleanupState(state);
    }
    this.io = null;
  }
}

const monitor = new AppRuntimeMonitor();

module.exports = {
  AppRuntimeMonitor,
  monitor,
  DEFAULT_INTERVAL_MS,
  DEFAULT_CHECK_TIMEOUT_MS,
};
