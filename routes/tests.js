const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { getCached, setCached } = require('../services/playwrightCollector');
const { abortExecution, isRunning } = require('../services/playwrightRunner');
const { readEnv } = require('../services/envManager');
const { getEntorno } = require('../services/profileManager');
const { ensureGrid } = require('../services/dockerControl');
const testControl = require('../services/testControl');
const { monitor: appRuntimeMonitor } = require('../services/appRuntimeMonitor');

function getConfig(req) {
  return JSON.parse(fs.readFileSync(req.profile.config, 'utf-8'));
}

function emptyCatalog() {
  return { files: {}, total: 0, timestamp: null, projects: [], descriptions: {}, testProjects: {} };
}

function withDescriptions(data) {
  const descriptions =
    data && data.descriptions && typeof data.descriptions === 'object'
      ? data.descriptions
      : {};
  const testProjects =
    data && data.testProjects && typeof data.testProjects === 'object'
      ? data.testProjects
      : {};
  return { ...data, descriptions, testProjects };
}

function readCachedCatalog(req) {
  const memory = getCached(req.profile.id);
  if (memory) return memory;
  if (req.profile.collection && fs.existsSync(req.profile.collection)) {
    try {
      return JSON.parse(fs.readFileSync(req.profile.collection, 'utf-8'));
    } catch {}
  }
  return null;
}

function readCatalogProjects(req) {
  const data = readCachedCatalog(req);
  if (!data) return [];
  const projects = Array.isArray(data.projects) ? data.projects : [];
  return [...new Set(projects.map((p) => String(p || '').trim()).filter(Boolean))];
}

function validateProject(req, project) {
  const projects = readCatalogProjects(req);
  if (!projects.length) {
    return { error: 'El catálogo no tiene proyectos. Actualiza el catálogo antes de ejecutar.' };
  }
  const received = String(project || '').trim();
  if (!received) {
    return {
      error: `Proyecto requerido. Proyectos disponibles: ${projects.join(', ')}.`,
      projects,
    };
  }
  if (!projects.includes(received)) {
    return {
      error: `Proyecto "${received}" no válido. Proyectos disponibles: ${projects.join(', ')}.`,
      projects,
    };
  }
  return { project: received };
}

function getRunnerCmd(cfg) {
  // playwrightCmd preferido; pytestCmd deprecado (lectura tolerante)
  if (cfg && cfg.playwrightCmd) return cfg.playwrightCmd;
  if (cfg && cfg.pytestCmd) {
    console.warn('[config] `pytestCmd` está deprecado; migra a `playwrightCmd`.');
    return cfg.pytestCmd;
  }
  return 'npx playwright';
}

function resolveEnvVars(req, entornoName, envFile, projectPath) {
  if (entornoName) {
    const vars = getEntorno(req.profile.entornos, entornoName);
    if (vars) return Object.fromEntries(vars.filter(v => !v.isComment && v.key).map(v => [v.key, v.value]));
  }
  if (envFile && projectPath) {
    const fullPath = path.join(projectPath, path.basename(envFile));
    if (fs.existsSync(fullPath)) {
      return Object.fromEntries(
        readEnv(fullPath).filter(v => !v.isComment && v.key).map(v => [v.key, v.value])
      );
    }
  }
  return {};
}

// Returns last collection from memory or disk (fast — no CLI re-run)
router.get('/cached', (req, res) => {
  const mem = getCached(req.profile.id);
  if (mem) return res.json(withDescriptions(mem));

  const cachePath = req.profile.collection;
  if (!fs.existsSync(cachePath)) return res.json(emptyCatalog());
  try {
    const data = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
    if (!data.projects) data.projects = [];
    const normalized = withDescriptions(data);
    setCached(req.profile.id, normalized);
    res.json(normalized);
  } catch {
    res.json(emptyCatalog());
  }
});

router.get('/collect', async (req, res) => {
  try {
    const cfg = getConfig(req);
    const { projectPath } = cfg;
    const runnerCmd = getRunnerCmd(cfg);
    if (!projectPath) return res.status(400).json({ error: 'Project path not configured' });
    let result;
    try {
      result = await testControl.collect(req.profile, runnerCmd);
    } catch (e) {
      if (e.code === 'AGENT_OFFLINE') {
        return res.status(503).json({ error: e.message, workstationId: e.workstationId });
      }
      throw e;
    }

    const collectedDescriptions =
      result.descriptions && typeof result.descriptions === 'object'
        ? result.descriptions
        : {};
    const collectedTestProjects =
      result.testProjects && typeof result.testProjects === 'object'
        ? result.testProjects
        : {};
    const previousCatalog = readCachedCatalog(req);
    const descriptions = Object.keys(collectedDescriptions).length
      ? collectedDescriptions
      : (previousCatalog && previousCatalog.descriptions) || {};
    const testProjects = Object.keys(collectedTestProjects).length
      ? collectedTestProjects
      : (previousCatalog && previousCatalog.testProjects) || {};

    const payload = {
      timestamp: new Date().toISOString(),
      files: result.files,
      total: result.total || 0,
      projects: result.projects || [],
      descriptions,
      testProjects,
      ...(result.errorFiles ? { errorFiles: result.errorFiles } : {})
    };

    // Caché en memoria y en disco
    setCached(req.profile.id, payload);
    try {
      const dataDir = req.profile.dataDir;
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(req.profile.collection, JSON.stringify(payload, null, 2), 'utf-8');
    } catch {}

    res.json(payload);
  } catch (e) {
    res.status(500).json({ error: e.message, raw: e.raw || '' });
  }
});

router.post('/run', async (req, res) => {
  try {
    if (isRunning(req.profile.id) || testControl.isRemoteRunning(req.profile.id)) {
      return res.status(409).json({ error: 'Execution already in progress' });
    }
    const { testIds, profileName, envFile, useDocker, params, paramsByTest, project, grep, workers, waitForApps, requireApps, autoStart } = req.body;
    // Sin selección, se ejecutan todos los tests del proyecto validado.
    const selectedTestIds = Array.isArray(testIds) ? testIds.filter(Boolean) : [];
    const cfg = getConfig(req);
    const { projectPath, seleniumRemoteUrl, envPath } = cfg;
    const runnerCmd = getRunnerCmd(cfg);
    if (!projectPath) return res.status(400).json({ error: 'Project path not configured' });

    const projectCheck = validateProject(req, project);
    if (projectCheck.error) {
      return res.status(400).json({
        error: projectCheck.error,
        ...(projectCheck.projects ? { projects: projectCheck.projects } : {}),
      });
    }

    let envVars = resolveEnvVars(req, profileName, envFile, projectPath);
    if (Object.keys(envVars).length === 0 && envPath && fs.existsSync(envPath)) {
      envVars = Object.fromEntries(
        readEnv(envPath).filter(v => !v.isComment && v.key).map(v => [v.key, v.value])
      );
    }
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        if (k && v !== undefined && v !== null && String(v).trim() !== '') {
          envVars[String(k).trim()] = String(v);
        }
      }
    }
    if (seleniumRemoteUrl) envVars.SELENIUM_REMOTE_URL = seleniumRemoteUrl;
    const io = req.app.get('io');

    if (useDocker && seleniumRemoteUrl) {
      io.to(`profile:${req.profile.id}`).emit('execution:preparing', { message: 'Iniciando Selenium en Docker (esperando healthcheck)...' });
      try {
        await ensureGrid(io, req.profile);
      } catch (e) {
        io.to(`profile:${req.profile.id}`).emit('execution:prepare-failed', { error: e.message });
        return res.status(500).json({ error: e.message });
      }
    }

    const cleanPerTest = {};
    if (paramsByTest && typeof paramsByTest === 'object') {
      for (const [id, kv] of Object.entries(paramsByTest)) {
        if (!kv || typeof kv !== 'object') continue;
        const o = {};
        for (const [k, v] of Object.entries(kv)) {
          if (k && v !== undefined && v !== null && String(v).trim() !== '') o[String(k).trim()] = String(v);
        }
        if (Object.keys(o).length) cleanPerTest[id] = o;
      }
    }

    const options = {};
    options.project = projectCheck.project;
    if (grep) options.grep = grep;
    if (workers) options.workers = workers;
    if (cfg && cfg.evidence) options.evidence = cfg.evidence;
    options.errorImagesPath = cfg && cfg.errorImagesPath ? cfg.errorImagesPath : '';
    options.testReportEnabled = !!(cfg && cfg.testReportEnabled === true);
    options.testReportPath = cfg && typeof cfg.testReportPath === 'string' ? cfg.testReportPath : '';
    options.docsPath = cfg && typeof cfg.docsPath === 'string' ? cfg.docsPath : '';

    // Integración opcional: por defecto no cambia el comportamiento.
    const runtimeWait = waitForApps === true || (waitForApps === undefined && cfg.waitForApps === true);
    const runtimeRequire = requireApps === true || (requireApps === undefined && cfg.requireApps === true);
    const runtimeAutoStart = autoStart === true;
    if (runtimeWait) {
      const ready = await appRuntimeMonitor.ensureAppsReady(req.profile.id, {
        autoStart: runtimeAutoStart,
        timeoutMs: Number(process.env.RUNLABQA_RUNTIME_APPS_WAIT_MS) || 30000,
      });
      io.to(`profile:${req.profile.id}`).emit('runtime:apps-status', ready.snapshot);
      if (!ready.ok) {
        const message = 'Las aplicaciones bajo prueba no están listas.';
        if (runtimeRequire) {
          return res.status(409).json({ error: message, runtimeApps: ready.snapshot, code: 'APPS_NOT_READY' });
        }
        io.to(`profile:${req.profile.id}`).emit('execution:warning', {
          profileId: req.profile.id,
          message,
          kind: 'runtime-apps-not-ready',
          snapshot: ready.snapshot,
        });
      }
    }

    const dispatch = await testControl.run(io, req.profile, {
      profileId: req.profile.id,
      testIds: selectedTestIds,
      projectPath,
      runnerCmd,
      envVars,
      paramsByTest: cleanPerTest,
      reportsDir: req.profile.reportsDir,
      options,
    });
    res.json({
      success: true,
      message: `Starting ${selectedTestIds.length} tests`,
      transport: dispatch.mode,
      ...(dispatch.requestId ? { requestId: dispatch.requestId, runId: dispatch.runId, workstationId: dispatch.agentId } : {}),
    });
  } catch (e) {
    if (e.code === 'AGENT_OFFLINE') {
      return res.status(503).json({ error: e.message, workstationId: e.workstationId });
    }
    res.status(500).json({ error: e.message });
  }
});

router.post('/abort', async (req, res) => {
  try {
    const result = await testControl.abort(req.profile, { profileId: req.profile.id });
    if (!result.remote) abortExecution(req.profile.id);
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(e.code === 'AGENT_OFFLINE' ? 503 : 502).json({ error: e.message });
  }
});

router.get('/status', (req, res) => {
  res.json({
    running: isRunning(req.profile.id) || testControl.isRemoteRunning(req.profile.id),
  });
});

router.get('/file', (req, res) => {
  try {
    const { name } = req.query;
    if (!name) return res.status(400).json({ error: 'name requerido' });
    const { projectPath } = getConfig(req);
    if (!projectPath) return res.status(400).json({ error: 'Proyecto no configurado' });

    const filePath = path.resolve(projectPath, name);
    if (!filePath.startsWith(path.resolve(projectPath))) {
      return res.status(403).json({ error: 'Acceso denegado' });
    }
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archivo no encontrado' });

    const content = fs.readFileSync(filePath, 'utf-8');
    const stats = fs.statSync(filePath);
    res.json({ content, path: filePath, size: stats.size, mtime: stats.mtime });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/file', (req, res) => {
  try {
    const { name, content } = req.body;
    if (!name) return res.status(400).json({ error: 'name requerido' });
    if (content === undefined || content === null) return res.status(400).json({ error: 'content requerido' });

    const { projectPath } = getConfig(req);
    if (!projectPath) return res.status(400).json({ error: 'Proyecto no configurado' });

    const filePath = path.resolve(projectPath, name);
    if (!filePath.startsWith(path.resolve(projectPath))) {
      return res.status(403).json({ error: 'Acceso denegado' });
    }
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archivo no encontrado' });

    fs.writeFileSync(filePath, content, 'utf-8');
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
