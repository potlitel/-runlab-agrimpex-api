// API aditiva de readiness de aplicaciones bajo prueba. Todas las rutas llegan
// después de `resolveProfile`, así que nunca operan sobre otro perfil.
const express = require('express');
const { monitor } = require('../services/appRuntimeMonitor');
const { APP_ID_RE } = require('../services/runtimeAppConfig');

const router = express.Router();

function validId(req, res) {
  if (APP_ID_RE.test(req.params.id || '')) return true;
  res.status(400).json({ error: 'invalid-app-id' });
  return false;
}

function sendResult(res, result) {
  if (!result) return res.status(404).json({ error: 'app-not-found' });
  if (result.ok) return res.json(result);
  const status = Number(result.status) >= 400 && Number(result.status) <= 599
    ? Number(result.status)
    : 500;
  return res.status(status).json({
    error: result.reason || 'runtime-action-failed',
    ...(result.results ? { results: result.results } : {}),
    ...(result.snapshot ? { snapshot: result.snapshot } : {}),
  });
}

// GET no produce acciones: sólo lee el estado en memoria del worker.
router.get('/status', (req, res) => {
  res.json(monitor.snapshot(req.profile.id));
});

router.post('/check', async (req, res) => {
  try {
    res.json(await monitor.check(req.profile.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/check/:id', async (req, res) => {
  if (!validId(req, res)) return;
  try {
    const snapshot = await monitor.check(req.profile.id, req.params.id);
    if (!snapshot) return res.status(404).json({ error: 'app-not-found' });
    res.json(snapshot);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/start-all', async (req, res) => {
  try {
    sendResult(res, await monitor.startAll(req.profile.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/stop-all', async (req, res) => {
  try {
    sendResult(res, await monitor.stopAll(req.profile.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/:id/start', async (req, res) => {
  if (!validId(req, res)) return;
  try {
    sendResult(res, await monitor.startApp(req.profile.id, req.params.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/:id/stop', async (req, res) => {
  if (!validId(req, res)) return;
  try {
    sendResult(res, await monitor.stopApp(req.profile.id, req.params.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
