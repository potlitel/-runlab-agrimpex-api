const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { resetProjectData, samePath } = require('../services/projectData');
const {
  configDefaults,
  normalizeRuntimeApps,
  normalizeRuntimeOptions,
  redactSecrets,
} = require('../services/runtimeAppConfig');
const {
  normalizeNotificationsConfig,
  notificationsInputError,
} = require('../services/notificationManager');

const RUNTIME_APP_PUBLIC_KEYS = [
  'id', 'name', 'cwd', 'healthUrl', 'startCommand', 'autoStart',
  'healthExpected', 'startTimeoutMs', 'stopCommand',
];

// Nunca devolver campos arbitrarios (p. ej. `env`, tokens o secretos) dentro de
// las apps bajo prueba; la configuración se guarda tal cual y aquí se proyecta.
function publicConfig(config) {
  const copy = { ...config };
  if (Array.isArray(copy.runtimeApps)) {
    copy.runtimeApps = copy.runtimeApps.map((app) => {
      if (!app || typeof app !== 'object') return {};
      const out = {};
      for (const key of RUNTIME_APP_PUBLIC_KEYS) {
        if (app[key] === undefined) continue;
        out[key] = typeof app[key] === 'string' ? redactSecrets(app[key]) : app[key];
      }
      return out;
    });
  }
  return copy;
}

function openNativeDialog(type, startPath) {
  return new Promise((resolve, reject) => {
    const safe = (startPath || '').replace(/'/g, "''").replace(/`/g, '').replace(/\$/g, '');

    if (process.platform === 'win32') {
      let script;
      if (type === 'folder') {
        script = [
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
          "$d.Description = 'Seleccionar carpeta';",
          '$d.ShowNewFolderButton = $true;',
          safe ? `$d.SelectedPath = '${safe}';` : '',
          "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }"
        ].join(' ');
      } else {
        script = [
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$d = New-Object System.Windows.Forms.OpenFileDialog;',
          "$d.Filter = 'Env files (*.env)|*.env|All files (*.*)|*.*';",
          safe ? `$d.InitialDirectory = '${path.dirname(safe) || safe}';` : '',
          "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.FileName }"
        ].join(' ');
      }

      const proc = spawn('powershell', ['-NoProfile', '-Command', script]);
      let out = '';
      proc.stdout.on('data', d => { out += d.toString(); });
      proc.on('close', () => resolve(out.trim() || null));
      proc.on('error', () => resolve(null));

    } else if (process.platform === 'darwin') {
      const applescript = type === 'folder'
        ? `POSIX path of (choose folder with prompt "Seleccionar carpeta")`
        : `POSIX path of (choose file with prompt "Seleccionar archivo .env")`;
      const proc = spawn('osascript', ['-e', applescript]);
      let out = '';
      proc.stdout.on('data', d => { out += d.toString(); });
      proc.on('close', () => resolve(out.trim().replace(/\n$/, '') || null));
      proc.on('error', () => resolve(null));

    } else {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return reject(new Error('El explorador nativo no está disponible en este entorno (servidor/headless). Ingresa la ruta manualmente.'));
      }
      const args = type === 'folder'
        ? ['--file-selection', '--directory', '--title=Seleccionar carpeta']
        : ['--file-selection', '--title=Seleccionar archivo .env'];
      const proc = spawn('zenity', args);
      let out = '';
      proc.stdout.on('data', d => { out += d.toString(); });
      proc.on('close', (code) => {
        const selected = out.trim() || null;
        if (selected) return resolve(selected);
        // code 1 puede ser cancelación; sin salida y sin display ya se manejó arriba.
        resolve(null);
      });
      proc.on('error', () => reject(new Error('El explorador nativo no está disponible en este entorno. Ingresa la ruta manualmente.')));
    }
  });
}

router.get('/browse', async (req, res) => {
  const type = req.query.type === 'file' ? 'file' : 'folder';
  const startPath = req.query.startPath || '';
  try {
    const selected = await openNativeDialog(type, startPath);
    res.json(selected ? { path: selected } : { path: null, cancelled: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function findEnvFile(projectPath, depth = 2) {
  if (!projectPath || !fs.existsSync(projectPath)) return null;
  try {
    if (!fs.statSync(projectPath).isDirectory()) return null;
  } catch { return null; }

  const root = path.join(projectPath, '.env');
  if (fs.existsSync(root) && fs.statSync(root).isFile()) return root;

  if (depth <= 0) return null;
  let entries;
  try { entries = fs.readdirSync(projectPath, { withFileTypes: true }); }
  catch { return null; }

  const SKIP = new Set(['node_modules', 'venv', '.git', '__pycache__', '.idea', '.vscode', 'dist', 'build']);
  for (const e of entries) {
    if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith('.')) continue;
    const found = findEnvFile(path.join(projectPath, e.name), depth - 1);
    if (found) return found;
  }
  return null;
}

function detectProjectMcp(projectPath) {
  if (!projectPath || !fs.existsSync(projectPath)) return { detected: false, signals: [] };
  try {
    if (!fs.statSync(projectPath).isDirectory()) return { detected: false, signals: [] };
  } catch { return { detected: false, signals: [] }; }

  const signals = [];

  // package.json: dependencias y scripts relacionados con MCP (p.ej. @playwright/mcp)
  const pkgPath = path.join(projectPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
      for (const section of sections) {
        const deps = pkg && pkg[section] && typeof pkg[section] === 'object' ? pkg[section] : {};
        for (const name of Object.keys(deps)) {
          if (/(@playwright\/mcp|\bplaywright-mcp\b|(^|[\/\-_])mcp([\/\-_]|$))/i.test(name) || /^@.*\/.*mcp/i.test(name)) {
            signals.push(`dependency:${name}`);
          }
        }
      }
      const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      for (const [key, value] of Object.entries(scripts)) {
        const text = `${key} ${String(value ?? '')}`;
        if (/@playwright\/mcp|\bplaywright-mcp\b|\bmcp-server\b/i.test(text)) {
          signals.push(`script:${key}`);
        }
      }
    } catch {}
  }

  // Archivos de configuración MCP comunes en la raíz del proyecto
  const mcpFiles = ['mcp.json', '.mcp.json', 'mcp.config.json', 'mcp-config.json', '.cursor/mcp.json', '.vscode/mcp.json', 'claude_desktop_config.json'];
  for (const rel of mcpFiles) {
    try {
      if (fs.existsSync(path.join(projectPath, rel))) signals.push(`file:${rel}`);
    } catch {}
  }

  // Configuraciones de clientes/agentes con sección MCP (p. ej. opencode.json)
  const mcpConfigFiles = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];
  for (const rel of mcpConfigFiles) {
    const full = path.join(projectPath, rel);
    try {
      if (!fs.existsSync(full)) continue;
      const raw = fs.readFileSync(full, 'utf-8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // JSONC/simple comments fallback
        const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s+)\/\/.*$/gm, '');
        try { parsed = JSON.parse(stripped); } catch {}
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const mcp = parsed.mcp || parsed.mcpServers;
      if (mcp && typeof mcp === 'object' && !Array.isArray(mcp) && Object.keys(mcp).length > 0) {
        signals.push(`config:${rel}`);
        for (const [name, cfg] of Object.entries(mcp)) {
          if (cfg && typeof cfg === 'object' && cfg.enabled === false) continue;
          signals.push(`server:${name}`);
        }
      }
    } catch {}
  }

  // Documentación del proyecto que declara integración Playwright MCP
  try {
    const readmePath = path.join(projectPath, 'README.md');
    if (fs.existsSync(readmePath)) {
      const readme = fs.readFileSync(readmePath, 'utf-8');
      if (/@playwright\/mcp/i.test(readme) || /Playwright MCP/i.test(readme)) {
        signals.push('docs:README.md');
      }
    }
  } catch {}

  // Referencias en playwright.config.*
  try {
    const entries = fs.readdirSync(projectPath);
    for (const entry of entries) {
      if (!/^playwright\.config\.(t|j)sx?$|^playwright\.config\.mjs$|^playwright\.config\.cjs$/i.test(entry)) continue;
      try {
        const content = fs.readFileSync(path.join(projectPath, entry), 'utf-8');
        if (/@playwright\/mcp|\bplaywright-mcp\b/i.test(content)) signals.push(`config:${entry}`);
      } catch {}
    }
  } catch {}

  const unique = [...new Set(signals)];
  return { detected: unique.length > 0, signals: unique };
}

router.get('/detect-env', (req, res) => {
  try {
    const projectPath = req.query.projectPath || '';
    res.json({ path: findEnvFile(projectPath) });
  } catch (e) {
    res.status(500).json({ error: e.message, path: null });
  }
});

function readConfig(p) {
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}

function writeConfig(p, data) {
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
}

const { isInside: pathIsInside, hasTraversal: pathHasTraversal, isAbsoluteLike } = require('../services/markdownDocs');

/**
 * Valida `docsPath`/`testReportPath` sin exigir que el destino exista.
 * - `''` es válido y significa "usar el valor por defecto".
 * - Se rechazan NUL y segmentos `..`.
 * - Las rutas absolutas deben quedar contenidas en `projectPath`.
 */
function validateConfigPath(rawValue, { projectPath, field }) {
  if (rawValue === undefined) return { ok: true, skipped: true };
  if (rawValue === null) return { ok: true, value: '' };
  if (typeof rawValue !== 'string') {
    return { ok: false, error: `${field} debe ser una cadena de texto` };
  }
  const value = rawValue.trim();
  if (!value) return { ok: true, value: '' };
  if (value.includes('\0') || pathHasTraversal(value)) {
    return { ok: false, error: `${field} contiene una ruta no permitida` };
  }
  if (isAbsoluteLike(value)) {
    const projectRoot = projectPath ? path.resolve(projectPath) : '';
    const windowsOnly = path.win32.isAbsolute(value) && !path.isAbsolute(value);
    const resolved = windowsOnly ? null : path.resolve(value);
    if (!projectRoot || !resolved || !pathIsInside(projectRoot, resolved)) {
      return { ok: false, error: `${field} debe estar dentro de la carpeta del proyecto` };
    }
  }
  return { ok: true, value };
}

router.get('/', (req, res) => {
  try {
    const config = readConfig(req.profile.config);
    res.json({
      ...publicConfig(config),
      notifications: normalizeNotificationsConfig(config.notifications),
      projectFeatures: {
        mcp: detectProjectMcp(config.projectPath || '')
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/', (req, res) => {
  try {
    const {
      projectPath, envPath, playwrightCmd, pytestCmd,
      txtFolderPath, seleniumRemoteUrl, errorImagesPath, jsonDataPath,
      workstationId, evidence, runtimeApps, waitForApps, requireApps,
      docsPath, testReportEnabled, testReportPath, notifications
    } = req.body;

    let prevProjectPath = '';
    let prevTxtFolderPath = '';
    let prevSeleniumRemoteUrl = '';
    let prevErrorImagesPath = '';
    let prevJsonDataPath = '';
    let prevPlaywrightCmd = '';
    let prevPytestCmd = '';
    let prevEvidence = undefined;
    let prevConfig = {};
    try {
      prevConfig = readConfig(req.profile.config) || {};
      prevProjectPath = prevConfig.projectPath || '';
      prevTxtFolderPath = prevConfig.txtFolderPath || '';
      prevSeleniumRemoteUrl = prevConfig.seleniumRemoteUrl || '';
      prevErrorImagesPath = prevConfig.errorImagesPath || '';
      prevJsonDataPath = prevConfig.jsonDataPath || '';
      prevPlaywrightCmd = prevConfig.playwrightCmd || '';
      prevPytestCmd = prevConfig.pytestCmd || 'pytest';
      prevEvidence = prevConfig.evidence;
    } catch {}

    if (pytestCmd && !playwrightCmd) {
      console.warn('[config] `pytestCmd` está deprecado; usa `playwrightCmd` para proyectos Playwright.');
    }

    const projectChanged = !samePath(prevProjectPath, projectPath);
    const nextProjectPath = projectPath !== undefined ? projectPath : prevProjectPath;

    const docsPathCheck = validateConfigPath(docsPath, {
      projectPath: nextProjectPath,
      field: 'docsPath',
    });
    if (!docsPathCheck.ok) {
      return res.status(400).json({ error: docsPathCheck.error, field: 'docsPath' });
    }

    if (testReportEnabled !== undefined && typeof testReportEnabled !== 'boolean') {
      return res.status(400).json({
        error: 'testReportEnabled debe ser booleano',
        field: 'testReportEnabled',
      });
    }

    const testReportPathCheck = validateConfigPath(testReportPath, {
      projectPath: nextProjectPath,
      field: 'testReportPath',
    });
    if (!testReportPathCheck.ok) {
      return res.status(400).json({ error: testReportPathCheck.error, field: 'testReportPath' });
    }

    const notificationsError = notificationsInputError(notifications);
    if (notificationsError) {
      return res.status(400).json({
        error: notificationsError.error,
        field: notificationsError.field,
      });
    }

    // Apps bajo prueba: nunca se infieren de `projectPath` ni del README del
    // kit. Sólo se aceptan las declaradas explícitamente y se validan.
    const defaults = configDefaults();
    let nextRuntimeApps = Array.isArray(prevConfig.runtimeApps)
      ? prevConfig.runtimeApps
      : defaults.runtimeApps;
    if (runtimeApps !== undefined) {
      const normalized = normalizeRuntimeApps(runtimeApps, {
        projectPath: projectPath !== undefined ? projectPath : prevProjectPath,
      });
      if (normalized.errors.length) {
        return res.status(400).json({
          error: normalized.errors[0].error,
          appId: normalized.errors[0].id || undefined,
          errors: normalized.errors,
        });
      }
      nextRuntimeApps = normalized.apps;
    }
    const nextRuntimeOptions = normalizeRuntimeOptions({
      waitForApps: waitForApps !== undefined ? waitForApps : prevConfig.waitForApps,
      requireApps: requireApps !== undefined ? requireApps : prevConfig.requireApps,
    });

    const normalizedEvidence = evidence && typeof evidence === 'object' ? {
      screenshot: ['always', 'only-on-failure', 'off'].includes(evidence.screenshot) ? evidence.screenshot : (prevEvidence && prevEvidence.screenshot),
      video: ['on', 'off', 'retain-on-failure', 'on-first-retry'].includes(evidence.video) ? evidence.video : (prevEvidence && prevEvidence.video),
      trace: ['on', 'off', 'retain-on-failure', 'on-first-retry'].includes(evidence.trace) ? evidence.trace : (prevEvidence && prevEvidence.trace),
      fullPage: typeof evidence.fullPage === 'boolean' ? evidence.fullPage : (prevEvidence && typeof prevEvidence.fullPage === 'boolean' ? prevEvidence.fullPage : undefined),
      imageFormat: ['png', 'jpeg', 'jpg'].includes(String(evidence.imageFormat || '').toLowerCase())
        ? String(evidence.imageFormat).toLowerCase()
        : (prevEvidence && prevEvidence.imageFormat),
      imageQuality: Number.isInteger(Number(evidence.imageQuality)) && Number(evidence.imageQuality) >= 1 && Number(evidence.imageQuality) <= 100
        ? Number(evidence.imageQuality)
        : (prevEvidence && prevEvidence.imageQuality),
      scale: ['css', 'device'].includes(String(evidence.scale || '').toLowerCase())
        ? String(evidence.scale).toLowerCase()
        : (prevEvidence && prevEvidence.scale),
    } : (evidence === null ? undefined : prevEvidence);

    // Remove undefined keys from evidence
    let finalEvidence = normalizedEvidence;
    if (finalEvidence && typeof finalEvidence === 'object') {
      finalEvidence = Object.fromEntries(Object.entries(finalEvidence).filter(([, v]) => v !== undefined));
      if (Object.keys(finalEvidence).length === 0) finalEvidence = undefined;
    }

    const updated = {
      ...prevConfig,
      projectPath: nextProjectPath,
      envPath: envPath !== undefined ? envPath : prevConfig.envPath,
      playwrightCmd: playwrightCmd !== undefined ? playwrightCmd : (prevPlaywrightCmd || ''),
      pytestCmd: pytestCmd !== undefined ? pytestCmd : prevPytestCmd,
      txtFolderPath: txtFolderPath !== undefined ? txtFolderPath : prevTxtFolderPath,
      workstationId: workstationId !== undefined ? workstationId : (prevConfig.workstationId || ''),
      seleniumRemoteUrl: seleniumRemoteUrl !== undefined ? seleniumRemoteUrl : prevSeleniumRemoteUrl,
      errorImagesPath: errorImagesPath !== undefined ? errorImagesPath : prevErrorImagesPath,
      jsonDataPath: jsonDataPath !== undefined ? jsonDataPath : prevJsonDataPath,
      runtimeApps: nextRuntimeApps,
      waitForApps: nextRuntimeOptions.waitForApps,
      requireApps: nextRuntimeOptions.requireApps,
      ...(finalEvidence ? { evidence: finalEvidence } : {})
    };

    // Campos nuevos: sólo se escriben cuando vienen en el body. El spread de
    // `prevConfig` conserva el valor previo (o la ausencia) en caso contrario.
    if (!docsPathCheck.skipped) updated.docsPath = docsPathCheck.value;
    if (testReportEnabled !== undefined) updated.testReportEnabled = testReportEnabled;
    if (!testReportPathCheck.skipped) updated.testReportPath = testReportPathCheck.value;
    if (notifications !== undefined) {
      updated.notifications = normalizeNotificationsConfig(notifications, prevConfig.notifications);
    }

    // Compatibilidad: si no hay playwrightCmd definido, mantener comportamiento previo con pytestCmd
    if (!updated.playwrightCmd && updated.pytestCmd) {
      // se permite; rutas resolverán el comando con tolerancia
    }

    writeConfig(req.profile.config, updated);

    let reset = null;
    if (projectChanged && prevProjectPath) {
      reset = resetProjectData(req.profile.reportsDir, req.profile.collection);
    }

    res.json({ success: true, config: publicConfig(updated), projectChanged, reset });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/validate', (req, res) => {
  try {
    const { projectPath, playwrightCmd, pytestCmd } = req.body;
    if (pytestCmd && !playwrightCmd) {
      console.warn('[config] `pytestCmd` está deprecado; migra a `playwrightCmd`.');
    }
    if (!projectPath) return res.json({ valid: false, reason: 'No path provided' });
    if (!fs.existsSync(projectPath)) return res.json({ valid: false, reason: 'Path does not exist' });

    const stat = fs.statSync(projectPath);
    if (!stat.isDirectory()) return res.json({ valid: false, reason: 'Path is not a directory' });

    const contents = fs.readdirSync(projectPath);
    const hasPlaywright = contents.some(f => /^playwright\.config\.(t|j)sx?$|^playwright\.config\.mjs$|^playwright\.config\.cjs$/i.test(f));
    const hasPytest = contents.some(f =>
      f === 'pytest.ini' || f === 'conftest.py' || f === 'setup.cfg' ||
      f === 'pyproject.toml' || f.startsWith('test_') || f.endsWith('_test.py')
    );

    if (!hasPlaywright && !hasPytest) {
      return res.json({ valid: false, reason: 'No se encontraron marcadores de proyecto (playwright.config.* o pytest.ini/conftest.py/test_*.py)' });
    }
    res.json({ valid: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
