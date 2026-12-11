const express = require('express');
const router = express.Router();
const { statusAll, updateAll, detectDeployment } = require('../services/selfUpdate');
const systemUpdateLog = require('../services/systemUpdateLog');

// El endpoint de actualización ejecuta `git pull` y `npm install`, o sea código
// arbitrario del repo remoto. Este dashboard se publica por un túnel de
// Cloudflare, así que sin protección cualquiera con la URL podría dispararlo.
//
// Por eso viene DESHABILITADO por defecto: hay que definir UPDATE_TOKEN en el
// entorno del backend. El token no se envía en el bundle del frontend — lo
// teclea la persona al pulsar el botón — porque cualquier cosa incrustada en
// el JS es pública para quien cargue la página.
function requireUpdateToken(req, res, next) {
  const expected = process.env.UPDATE_TOKEN;
  if (!expected) {
    return res.status(503).json({
      error: 'La actualización remota está deshabilitada. Define UPDATE_TOKEN en el entorno del backend para activarla.',
      disabled: true,
    });
  }
  const given = req.get('x-update-token') || '';
  // Comparación de longitud constante para no filtrar el token carácter a
  // carácter mediante diferencias de tiempo.
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  const ok = a.length === b.length && require('crypto').timingSafeEqual(a, b);
  if (!ok) return res.status(401).json({ error: 'Token de actualización inválido.' });
  next();
}

// Estado de ambos repos. Es solo lectura (fetch + conteo), así que no pide
// token: sirve para que el dashboard muestre "hay N actualizaciones".
//
// En modo imagen no hay `.git` que consultar: devolver los dos errores de
// "No es un repositorio git" solo confundía. Se informa el modo de despliegue
// y la UI muestra las instrucciones de reconstrucción.
router.get('/updates', async (req, res) => {
  try {
    const deployment = detectDeployment();
    const repos = deployment.mode === 'image' ? [] : await statusAll();
    res.json({ repos, enabled: !!process.env.UPDATE_TOKEN, deployment });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bitácora persistida de eventos de actualización. La lectura no requiere
// token (igual que /updates); la limpieza sí, porque modifica el servidor.
router.get('/update-log', async (req, res) => {
  try {
    const rawLimit = typeof req.query.limit === 'string'
      ? Number.parseInt(req.query.limit, 10)
      : undefined;
    res.json(await systemUpdateLog.list(rawLimit));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/update-log', requireUpdateToken, async (req, res) => {
  try {
    res.json(await systemUpdateLog.clear());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

let running = false;

router.post('/update', requireUpdateToken, async (req, res) => {
  // La política de despliegue se evalúa también aquí: el token no debe poder
  // saltarse que el modo (imagen, mixto o producción sin opt-in) prohíba
  // tocar los repositorios.
  const deployment = detectDeployment();
  if (!deployment.canUpdate) {
    return res.status(403).json({
      error: deployment.reason,
      disabled: true,
      deployment,
    });
  }

  // Dos actualizaciones simultáneas se pisarían en el mismo working tree.
  if (running) return res.status(409).json({ error: 'Ya hay una actualización en curso.' });
  running = true;

  const io = req.app.get('io');
  const emit = (message, type = 'info') => {
    const entry = systemUpdateLog.createEntry({ message, type });
    if (!entry) return;
    // Persistir antes de emitir para que el historial no pierda el evento si
    // el socket se corta justo después; un fallo de bitácora no aborta update.
    systemUpdateLog
      .append(entry)
      .catch((error) => {
        console.error('[system] no se pudo persistir el evento de actualización:', error.message);
      })
      .finally(() => {
        if (io) io.emit('system:update', entry);
      });
  };

  try {
    emit('Buscando actualizaciones…', 'info');
    const results = await updateAll(emit);
    const cambiaron = results.filter(r => r.updated);
    emit(
      cambiaron.length
        ? `Listo: ${cambiaron.map(r => r.key).join(' y ')} actualizado(s).`
        : 'Todo estaba al día.',
      'success',
    );
    res.json({ success: true, results });
  } catch (e) {
    emit(`Falló: ${e.message}`, 'error');
    res.status(500).json({ error: e.message });
  } finally {
    running = false;
  }
});

module.exports = router;
