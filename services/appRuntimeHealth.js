// Comprobación de readiness HTTP(S) de una app bajo prueba. Nunca reenvía el
// body ni expone valores de entorno; la decisión de salud es configurable.
const http = require('http');
const https = require('https');
const { normalizeHealthUrl, redactSecrets } = require('./runtimeAppConfig');

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_JSON_BYTES = 4096;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLocalHost(host) {
  return LOCAL_HOSTS.has(String(host || '').toLowerCase());
}

function errorReason(error) {
  const code = error && error.code ? String(error.code) : '';
  if (code === 'ABORT_ERR') return 'timeout al conectar';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return 'conexión rechazada';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS no disponible';
  if (code.startsWith('CERT_') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return 'certificado TLS no válido';
  }
  return 'no se pudo comprobar la aplicación';
}

function result(status, checkedAt, extra = {}) {
  return { status, checkedAt, ...extra };
}

function checkJson(res, resolve, checkedAt) {
  let size = 0;
  let body = '';
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    let healthy = false;
    try {
      const parsed = JSON.parse(body);
      healthy = !!parsed && typeof parsed === 'object';
    } catch {
      healthy = false;
    }
    resolve(result(healthy ? 'running' : 'down', checkedAt, {
      ...(healthy ? {} : { lastError: 'respuesta JSON no válida' }),
    }));
  };
  res.on('data', (chunk) => {
    if (done) return;
    const remaining = MAX_JSON_BYTES - size;
    if (remaining <= 0) {
      res.destroy();
      finish();
      return;
    }
    const slice = chunk.subarray(0, remaining);
    size += slice.length;
    body += slice.toString('utf-8');
    if (size >= MAX_JSON_BYTES) {
      res.destroy();
      finish();
    }
  });
  res.on('end', finish);
  res.on('error', () => finish());
}

async function checkApp(app, options = {}) {
  const checkedAt = new Date().toISOString();
  if (!app || typeof app !== 'object') {
    return result('not-configured', checkedAt, { lastError: 'app no configurada' });
  }
  const url = normalizeHealthUrl(app.healthUrl);
  if (url.error) {
    return result('not-configured', checkedAt, { lastError: url.error });
  }

  const expected = ['http', '2xx', 'json'].includes(app.healthExpected) ? app.healthExpected : 'http';
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    const controller = new AbortController();
    const externalSignal = options.signal;
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      resolve(value);
    };
    const onExternalAbort = () => {
      controller.abort();
      finish(result('down', checkedAt, { lastError: 'comprobación cancelada' }));
    };
    timer = setTimeout(() => {
      controller.abort();
      finish(result('down', checkedAt, { lastError: 'timeout al conectar' }));
    }, timeoutMs);
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const transport = url.scheme === 'https' ? https : http;
    const requestOptions = {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: '*/*', connection: 'close' },
      // Certificado local autofirmado: sólo para esta request, nunca global.
      ...(url.scheme === 'https' && isLocalHost(url.host) ? { rejectUnauthorized: false } : {}),
    };

    const req = transport.request(url.value, requestOptions, (res) => {
      const status = res.statusCode || 0;
      if (expected === 'http') {
        res.resume();
        finish(result('running', checkedAt));
      } else if (expected === '2xx') {
        res.resume();
        const ok = status >= 200 && status < 300;
        finish(result(ok ? 'running' : 'down', checkedAt, {
          ...(ok ? {} : { lastError: `respuesta HTTP ${status}` }),
        }));
      } else {
        checkJson(res, finish, checkedAt);
      }
    });
    req.on('error', (error) => {
      finish(result('down', checkedAt, {
        lastError: redactSecrets(errorReason(error)),
      }));
    });
    req.end();
  });
}

module.exports = { checkApp, isLocalHost, DEFAULT_TIMEOUT_MS };
