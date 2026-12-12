const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  runTests,
  buildArgs,
  deriveGrep,
  classifyRunFailure,
  shellQuoteArg,
  rewriteUrlHost,
  buildDockerHostEnv,
  resolveHostIp,
  readKitEnvValue,
  createEvidenceConfigOverride,
  buildEvidenceEnv,
  EVIDENCE_ENV_DEFAULTS,
  collectAttachments,
  flattenJsonReport,
  normalizeReportAssets,
  detectImageFormat,
  publishEvidence,
  attachmentBytes,
  ATTACHMENT_BYTES,
  EVIDENCE_MANIFEST,
} = require('./playwrightRunner');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function pngBuffer(width = 180, height = 60) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

test('detectImageFormat reconoce la firma real del archivo', () => {
  assert.deepStrictEqual(detectImageFormat(pngBuffer()), { ext: '.png', contentType: 'image/png' });
  assert.deepStrictEqual(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])), {
    ext: '.jpg',
    contentType: 'image/jpeg',
  });
  assert.strictEqual(detectImageFormat(Buffer.from('esto no es una imagen')), null);
  assert.ok(attachmentBytes(pngBuffer().toString('base64')).equals(pngBuffer()));
});

test('un adjunto body-only se escribe en assets y obtiene assetPath y contentType', () => {
  const root = tempDir('runlab-body-');
  const runAssetsDir = path.join(root, 'assets');
  const body = pngBuffer();
  const collected = collectAttachments({
    attachments: [{ name: 'screenshot-pf1-success', contentType: 'image/png', body }],
  });
  assert.strictEqual(collected[0].path, '');
  assert.ok(collected[0][ATTACHMENT_BYTES]);

  const report = { id: 'report_body', summary: {}, tests: [{ id: 'spec::T1', status: 'passed', attachments: collected }] };
  normalizeReportAssets(report, path.join(root, 'project'), runAssetsDir);

  const att = report.tests[0].attachments[0];
  assert.strictEqual(att.assetPath, 'attachments/screenshot-pf1-success.png');
  assert.strictEqual(att.contentType, 'image/png');
  assert.strictEqual(att.name, 'screenshot-pf1-success');
  assert.ok(fs.existsSync(path.join(runAssetsDir, att.assetPath)));
  assert.strictEqual(report.summary.previewImage, att.assetPath);
  // Los bytes no deben acabar serializados en el reporte.
  assert.ok(!JSON.stringify(report).includes('base64'));
});

test('la publicación incluye capturas de tests que pasan y artefactos de fallo', () => {
  const errors = require('../routes/errors');
  const root = tempDir('runlab-publish-');
  const runAssetsDir = path.join(root, 'assets');
  const reportsDir = path.join(root, 'reports');
  const folder = path.join(root, 'gallery');
  const reportId = 'report_publish';
  fs.mkdirSync(runAssetsDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  const report = {
    id: reportId,
    timestamp: '2026-11-23T12:00:00.000Z',
    summary: {},
    tests: [
      {
        id: 'spec::T-pass',
        status: 'passed',
        attachments: [{
          name: 'screenshot-pf1-success', contentType: 'image/png', path: '',
          [ATTACHMENT_BYTES]: pngBuffer(320, 180),
        }],
      },
      {
        id: 'spec::T-fail',
        status: 'failed',
        attachments: [{
          name: 'screenshot', contentType: 'image/png', path: '',
          [ATTACHMENT_BYTES]: pngBuffer(640, 360),
        }],
      },
    ],
  };
  normalizeReportAssets(report, path.join(root, 'project'), runAssetsDir);
  publishEvidence(report, runAssetsDir, root, { errorImagesPath: folder });
  fs.writeFileSync(path.join(reportsDir, `${reportId}.json`), JSON.stringify(report, null, 2));

  const reportItems = errors.collectReportItems({ profile: { reportsDir } });
  const passingFromReport = reportItems.find(i => i.testId === 'spec::T-pass');
  assert.ok(passingFromReport, '/errors/images debe incluir capturas de tests que pasan');
  assert.strictEqual(passingFromReport.status, 'passed');
  assert.strictEqual(passingFromReport.source, 'report');
  assert.strictEqual(passingFromReport.evidenceSource, 'capture');
  assert.strictEqual(passingFromReport.width, 320);
  assert.strictEqual(passingFromReport.height, 180);

  const folderItems = errors.collectFolderItems(null, folder);
  assert.ok(!folderItems.some(i => i.name.startsWith('.runlab')), 'el manifiesto no es evidencia');
  const passingFromFolder = folderItems.find(i => i.status === 'passed');
  const failingFromFolder = folderItems.find(i => i.status === 'failed');
  assert.ok(passingFromFolder, 'la galería debe tener la captura del test exitoso');
  assert.ok(failingFromFolder, 'la galería debe conservar el screenshot de fallo');
  assert.strictEqual(passingFromFolder.evidenceSource, 'capture');
  assert.strictEqual(failingFromFolder.evidenceSource, 'failure-artifact');
  assert.strictEqual(passingFromFolder.width, 320);

  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${reportId}.json`), 'utf-8'));
  assert.strictEqual(stored.tests[0].attachments[0].status, 'passed');
  assert.strictEqual(stored.tests[0].attachments[0].evidenceSource, 'capture');
  assert.strictEqual(stored.tests[0].attachments[0].width, 320);
});

test('flattenJsonReport extrae las capturas declaradas por anotación', () => {
  const report = {
    suites: [{
      title: 'spec.spec.ts',
      file: 'spec.spec.ts',
      specs: [{
        title: 'captura declarada',
        file: 'spec.spec.ts',
        tests: [{
          status: 'passed',
          annotations: [
            { type: 'expected-screenshot', description: 'screenshot-estado' },
            { type: 'slow' },
          ],
          results: [{ status: 'passed', attachments: [] }],
        }],
      }],
    }],
  };
  const tests = flattenJsonReport(report, '/tmp/proyecto');
  assert.deepStrictEqual(tests[0].expectedScreenshots, ['screenshot-estado']);
});

test('una corrida señala la captura declarada que no se adjuntó', async () => {
  function fakeIo() {
    return { to: () => ({ emit() {} }), emit() {} };
  }
  const root = tempDir('runlab-integrity-');
  const reportsDir = path.join(root, 'reports');
  const fakeReport = {
    config: { rootDir: root },
    suites: [{
      title: 'spec.spec.ts',
      file: 'spec.spec.ts',
      specs: [
        {
          title: 'no adjunta',
          file: 'spec.spec.ts',
          tests: [{
            status: 'passed',
            annotations: [{ type: 'expected-screenshot', description: 'screenshot-faltante' }],
            results: [{ status: 'passed', duration: 10, attachments: [] }],
          }],
        },
        {
          title: 'sí adjunta',
          file: 'spec.spec.ts',
          tests: [{
            status: 'passed',
            annotations: [{ type: 'expected-screenshot', description: 'screenshot-presente' }],
            results: [{
              status: 'passed',
              duration: 10,
              attachments: [{
                name: 'screenshot-presente',
                contentType: 'image/png',
                body: pngBuffer().toString('base64'),
              }],
            }],
          }],
        },
      ],
    }],
    stats: { expected: 2 },
  };
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
const report = ${JSON.stringify(fakeReport)};
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(report));
`);

  const result = await runTests(
    fakeIo(), 'perfil-integridad', ['spec.spec.ts'], root,
    `node ${fakeScript}`, {}, {}, reportsDir,
  );
  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));

  assert.strictEqual(stored.integrity.issues.length, 1);
  assert.strictEqual(stored.integrity.missingScreenshots.length, 1);
  assert.strictEqual(stored.integrity.missingScreenshots[0].name, 'screenshot-faltante');
  assert.strictEqual(stored.summary.integrityIssues, 1);
  assert.ok(stored.tests.some(t => t.expectedScreenshots.includes('screenshot-presente')));
  assert.ok(!JSON.stringify(stored).includes('"base64"'), 'los bytes del adjunto no se serializan en el reporte');
});

test('un adjunto corrupto se registra como incidencia sin abortar la normalización', () => {
  const root = tempDir('runlab-corrupto-');
  const runAssetsDir = path.join(root, 'assets');
  const projectPath = path.join(root, 'project');
  const corruptFile = path.join(projectPath, 'test-results', 'screenshot-path-corrupto.png');
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
  fs.writeFileSync(corruptFile, Buffer.from('esto no es un png'));

  const report = {
    id: 'report_corrupto',
    summary: {},
    tests: [{
      id: 'spec::T-mixto',
      status: 'passed',
      attachments: [
        { name: 'screenshot-valida', contentType: 'image/png', path: '', [ATTACHMENT_BYTES]: pngBuffer(100, 50) },
        { name: 'screenshot-corrupta', contentType: 'image/png', path: '', [ATTACHMENT_BYTES]: Buffer.from('bytes corruptos') },
        { name: 'screenshot-path-corrupto', contentType: 'image/png', path: corruptFile },
      ],
    }],
  };

  assert.doesNotThrow(() => normalizeReportAssets(report, projectPath, runAssetsDir));
  const [valid, corruptBody, corruptPath] = report.tests[0].attachments;
  assert.strictEqual(valid.assetPath, 'attachments/screenshot-valida.png');
  assert.strictEqual(corruptBody.assetPath, undefined);
  assert.strictEqual(corruptPath.assetPath, undefined);
  assert.strictEqual(report.integrity.invalidImages.length, 2);
  assert.strictEqual(report.summary.integrityIssues, 2);
  assert.ok(fs.existsSync(path.join(runAssetsDir, valid.assetPath)), 'la imagen válida se persiste igualmente');
});

test('buildArgs deriva el grep de los títulos y añade el proyecto validado', () => {
  const single = buildArgs([], ['tests/a.spec.ts::paga (VIP) [ok]?'], {}, { project: 'chromium' });
  assert.ok(single.includes('tests/a.spec.ts'));
  assert.ok(single.includes('--project=chromium'));
  const singleGrep = single[single.indexOf('-g') + 1];
  assert.strictEqual(singleGrep, 'paga \\(VIP\\) \\[ok\\]\\?');

  const multiple = buildArgs(
    [],
    ['tests/a.spec.ts::uno', 'tests/b.spec.ts::dos.caso', 'tests/a.spec.ts::uno'],
    {},
    { project: 'firefox' },
  );
  assert.deepStrictEqual(multiple.slice(multiple.indexOf('test') + 1, multiple.indexOf('--project=firefox')), [
    'tests/a.spec.ts',
    'tests/b.spec.ts',
  ]);
  assert.strictEqual(multiple[multiple.indexOf('-g') + 1], '(?:uno|dos\\.caso)');

  const all = buildArgs([], [], {}, { project: 'chromium' });
  assert.ok(!all.includes('-g'), 'sin selección no debe filtrar por título');
  assert.ok(all.includes('--project=chromium'));
  const noProject = buildArgs([], [], {}, {});
  assert.ok(!noProject.some((arg) => arg.startsWith('--project=')));

  const explicit = buildArgs([], ['tests/a.spec.ts::uno'], {}, { project: 'chromium', grep: '@smoke' });
  assert.strictEqual(explicit[explicit.indexOf('-g') + 1], '@smoke');

  assert.strictEqual(deriveGrep(['tests/a.spec.ts::solo']), 'solo');
  assert.strictEqual(deriveGrep([]), null);
});

test('la corrida registra el proyecto en execution:started y en el reporte final', async () => {
  const events = [];
  const fakeIo = { to: () => ({ emit(event, payload) { events.push({ event, payload }); } }), emit() {} };
  const root = tempDir('runlab-project-');
  const reportsDir = path.join(root, 'reports');
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
  config: { rootDir: ${JSON.stringify(root)}, projects: [{ name: 'chromium' }] },
  suites: [],
  stats: { expected: 0 },
}));
`);

  const result = await runTests(
    fakeIo, 'perfil-proyecto', ['tests/a.spec.ts::uno'], root,
    `node ${fakeScript}`, {}, {}, reportsDir, { project: 'chromium' },
  );
  const started = events.find((e) => e.event === 'execution:started');
  assert.strictEqual(started.payload.project, 'chromium');
  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));
  assert.strictEqual(stored.project, 'chromium');
});

test('los eventos test:* incluyen el proyecto y se emiten a la sala del perfil', async () => {
  const events = [];
  const rooms = [];
  const fakeIo = {
    emit() {},
    to(room) {
      rooms.push(room);
      return { emit(event, payload) { events.push({ event, payload }); } };
    },
  };
  const root = tempDir('runlab-events-');
  const reportsDir = path.join(root, 'reports');
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
process.stdout.write('  ✓  1 [chromium] › a.spec.ts:3:5 › uno (1s)\\n');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
  config: { rootDir: ${JSON.stringify(root)}, projects: [{ name: 'chromium' }] },
  suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: [{ title: 'uno', file: 'a.spec.ts', tests: [{
    projectName: 'chromium', status: 'expected', results: [{ status: 'passed', duration: 10, attachments: [] }],
  }] }] }],
  stats: { expected: 1 },
}));
`);

  await runTests(
    fakeIo, 'perfil-evento', ['a.spec.ts::uno'], root,
    `node ${fakeScript}`, {}, {}, reportsDir, { project: 'chromium' },
  );

  const testEvents = events.filter((e) => e.event.startsWith('test:'));
  assert.ok(testEvents.some((e) => e.event === 'test:output'));
  assert.ok(testEvents.some((e) => e.event === 'test:started'));
  assert.ok(testEvents.some((e) => e.event === 'test:completed'));
  for (const event of testEvents) {
    assert.strictEqual(event.payload.project, 'chromium', `${event.event} sin proyecto`);
  }
  assert.ok(rooms.every((room) => room === 'profile:perfil-evento'));
});

test('la publicación de un mismo test en dos projects no se sobrescribe', () => {
  const root = tempDir('runlab-publish-projects-');
  const runAssetsDir = path.join(root, 'assets');
  const folder = path.join(root, 'gallery');
  fs.mkdirSync(path.join(runAssetsDir, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(runAssetsDir, 'attachments/a.png'), pngBuffer());
  fs.writeFileSync(path.join(runAssetsDir, 'attachments/b.png'), pngBuffer(320, 180));

  const report = {
    id: 'report_projects',
    timestamp: '2026-11-30T10:00:00.000Z',
    summary: {},
    tests: [
      {
        id: 'spec::T-mismo', project: 'chromium', status: 'passed',
        attachments: [{ name: 'a', contentType: 'image/png', assetPath: 'attachments/a.png' }],
      },
      {
        id: 'spec::T-mismo', project: 'firefox', status: 'passed',
        attachments: [{ name: 'b', contentType: 'image/png', assetPath: 'attachments/b.png' }],
      },
    ],
  };
  publishEvidence(report, runAssetsDir, root, { errorImagesPath: folder });

  const files = fs.readdirSync(folder).filter((name) => name !== EVIDENCE_MANIFEST);
  assert.strictEqual(files.length, 2);
  assert.ok(files.some((name) => name.includes('chromium')));
  assert.ok(files.some((name) => name.includes('firefox')));

  const manifest = JSON.parse(fs.readFileSync(path.join(folder, EVIDENCE_MANIFEST), 'utf-8'));
  const projects = Object.values(manifest.items).map((item) => item.project).sort();
  assert.deepStrictEqual(projects, ['chromium', 'firefox']);
});

test('buildEvidenceEnv traduce el perfil y descarta valores inválidos', () => {
  assert.deepStrictEqual(buildEvidenceEnv({
    imageFormat: 'jpeg', imageQuality: 72, scale: 'device', screenshot: 'always',
  }), {
    RUNLAB_SCREENSHOT_FORMAT: 'jpeg',
    RUNLAB_SCREENSHOT_QUALITY: '72',
    RUNLAB_SCREENSHOT_SCALE: 'device',
  });
  assert.deepStrictEqual(buildEvidenceEnv({ imageQuality: 900, scale: 'rar', imageFormat: 'webp' }), {});
  assert.deepStrictEqual(buildEvidenceEnv(null), {});
  assert.strictEqual(EVIDENCE_ENV_DEFAULTS.RUNLAB_SCREENSHOT_FORMAT, 'png');
});

test('la corrida inyecta y registra la configuración de evidencia del perfil', async () => {
  const events = [];
  const fakeIo = { to: () => ({ emit() {} }), emit() {} };
  fakeIo.to = () => ({
    emit(ev, payload) { events.push({ ev, payload }); },
  });
  const root = tempDir('runlab-env-');
  const reportsDir = path.join(root, 'reports');
  const fakeReport = {
    config: { rootDir: root },
    suites: [{
      title: 'spec.spec.ts',
      file: 'spec.spec.ts',
      specs: [{
        title: 'sin capturas',
        file: 'spec.spec.ts',
        tests: [{ status: 'passed', annotations: [], results: [{ status: 'passed', attachments: [] }] }],
      }],
    }],
    stats: { expected: 1 },
  };
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
process.stdout.write('fake playwright env ok\\n');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(${JSON.stringify(fakeReport)}));
`);

  const evidence = { screenshot: 'always', fullPage: true, imageFormat: 'jpg', imageQuality: 64, scale: 'device' };
  const result = await runTests(
    fakeIo, 'perfil-evidencia', ['spec.spec.ts'], root,
    `node ${fakeScript}`, { RUNLAB_SCREENSHOT_QUALITY: '10' }, {}, reportsDir, { evidence },
  );
  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));

  assert.strictEqual(stored.evidenceEnv.RUNLAB_SCREENSHOT_FORMAT, 'jpeg');
  assert.strictEqual(stored.evidenceEnv.RUNLAB_SCREENSHOT_QUALITY, '64', 'el perfil gana sobre envVars genérico');
  assert.strictEqual(stored.evidenceEnv.RUNLAB_SCREENSHOT_SCALE, 'device');
  assert.strictEqual(stored.evidenceEnv.RUNLAB_SCREENSHOT_TIMEOUT, '30000', 'default documentado');
  const logLines = events.filter(e => e.ev === 'test:output').map(e => e.payload.line);
  assert.ok(logLines.some(l => l.includes('RUNLAB_SCREENSHOT_FORMAT=jpeg') && l.includes('RUNLAB_SCREENSHOT_QUALITY=64')));
});

test('la documentación de la API coincide con los campos reales de evidencia', () => {
  const swagger = require('../swagger');
  const errors = require('../routes/errors');
  const schemas = swagger.components.schemas;
  const itemSchema = schemas.EvidenceItem;
  const documented = new Set(Object.keys(itemSchema.properties));
  const configDocumented = new Set(Object.keys(schemas.EvidenceConfig.properties));
  const galleryDocumented = new Set(Object.keys(schemas.EvidenceGalleryResponse.properties));

  const root = tempDir('runlab-docs-');
  const reportsDir = path.join(root, 'reports');
  const reportId = 'report_docs';
  fs.mkdirSync(path.join(reportsDir, reportId, 'assets'), { recursive: true });
  const imageRel = 'attachments/screenshot-docs.png';
  fs.mkdirSync(path.join(reportsDir, reportId, 'assets', 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(reportsDir, reportId, 'assets', imageRel), pngBuffer(240, 120));
  fs.writeFileSync(path.join(reportsDir, `${reportId}.json`), JSON.stringify({
    id: reportId,
    timestamp: '2026-11-23T12:00:00.000Z',
    summary: {},
    tests: [{
      id: 'spec::T-docs',
      status: 'passed',
      attachments: [{
        name: 'screenshot-docs', contentType: 'image/png', assetPath: imageRel,
        status: 'passed', source: 'report', evidenceSource: 'capture',
        captureName: 'screenshot-docs', width: 240, height: 120,
      }],
    }],
  }));

  const reportItem = errors.collectReportItems({ profile: { reportsDir } })[0];
  assert.ok(reportItem, 'el reporte debe generar un item de evidencia');
  for (const key of itemSchema.required) assert.ok(key in reportItem, `falta ${key} en /errors/images`);
  assert.deepStrictEqual(Object.keys(reportItem).filter(k => !documented.has(k)), []);
  for (const key of ['status', 'evidenceSource', 'captureName', 'width', 'height']) {
    assert.ok(documented.has(key), `Swagger no documenta ${key}`);
  }
  for (const key of ['imageFormat', 'imageQuality', 'scale']) {
    assert.ok(configDocumented.has(key), `Swagger no documenta config.evidence.${key}`);
  }
  for (const key of ['images', 'items', 'counts']) {
    assert.ok(galleryDocumented.has(key), `Swagger no documenta ${key}`);
  }
  assert.ok(swagger.paths['/api/errors/images'].get.responses['200'].content['application/json'].schema.$ref
    .endsWith('/EvidenceGalleryResponse'));

  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  for (const token of ['RUNLAB_SCREENSHOT_FORMAT', 'RUNLAB_SCREENSHOT_QUALITY', 'RUNLAB_SCREENSHOT_SCALE',
    'integrityIssues', '.runlab-evidence.json', 'captureName', 'evidenceSource']) {
    assert.ok(readme.includes(token), `README no documenta ${token}`);
  }
});

test('un adjunto con path existente conserva su nombre y ruta', () => {
  const root = tempDir('runlab-path-');
  const projectPath = path.join(root, 'project');
  const existing = path.join(projectPath, 'test-results', 'captura-original.png');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, pngBuffer());
  const runAssetsDir = path.join(root, 'assets');

  const report = {
    id: 'report_path',
    summary: {},
    tests: [{
      id: 'spec::T2',
      status: 'passed',
      attachments: [{ name: 'captura-original', contentType: 'image/png', path: existing }],
    }],
  };
  normalizeReportAssets(report, projectPath, runAssetsDir);

  const att = report.tests[0].attachments[0];
  assert.strictEqual(att.name, 'captura-original');
  assert.strictEqual(att.assetPath, 'test-results/captura-original.png');
  assert.strictEqual(att.path, existing);
  assert.ok(!fs.existsSync(path.join(runAssetsDir, 'attachments', 'captura-original.png')));
});

// ── Diagnóstico de corridas sin reporte JSON ─────────────────────────

test('classifyRunFailure traduce cada causa en un mensaje accionable', () => {
  const base = { reportPath: '/reports/r1.result.json' };

  assert.strictEqual(classifyRunFailure({ ...base, aborted: true }).code, 'aborted');

  const spawn = classifyRunFailure({ ...base, spawnError: new Error('spawn npx ENOENT') });
  assert.strictEqual(spawn.code, 'spawn-error');
  assert.ok(spawn.message.includes('spawn npx ENOENT'));

  const command = classifyRunFailure({ ...base, exitCode: 127, stderrTail: 'sh: 1: npx: not found' });
  assert.strictEqual(command.code, 'command-not-found');
  assert.ok(command.message.includes('npx playwright'));

  const malformed = classifyRunFailure({
    ...base,
    exitCode: 2,
    stderrTail: '/bin/sh: syntax error: unexpected "("',
  });
  assert.strictEqual(malformed.code, 'malformed-command');
  assert.ok(malformed.message.includes('syntax error'));
  assert.ok(malformed.message.includes('argumentos de la corrida'));

  const project = classifyRunFailure({
    ...base,
    exitCode: 1,
    project: 'chromium',
    stderrTail: 'Error: Project(s) chromium not found. Available projects: "inbond", "air-freight".',
  });
  assert.strictEqual(project.code, 'unknown-project');
  assert.ok(project.message.includes('El proyecto "chromium" no existe'));
  assert.ok(project.message.includes('"inbond", "air-freight"'));

  const noTests = classifyRunFailure({ ...base, exitCode: 1, grep: 'login', stderrTail: 'Error: No tests found' });
  assert.strictEqual(noTests.code, 'no-tests-matched');
  assert.ok(noTests.message.includes('filtro "login"'));

  const corrupt = classifyRunFailure({ ...base, jsonExists: true, jsonParseError: new Error('Unexpected end of JSON input') });
  assert.strictEqual(corrupt.code, 'corrupt-report');
  assert.ok(corrupt.message.includes('Unexpected end of JSON input'));

  const missing = classifyRunFailure({ ...base, exitCode: 0 });
  assert.strictEqual(missing.code, 'missing-report');
  assert.ok(missing.message.includes('/reports/r1.result.json'));

  const failed = classifyRunFailure({ ...base, exitCode: 1, stderrTail: 'Error: oops' });
  assert.strictEqual(failed.code, 'playwright-failed');
  assert.ok(failed.message.includes('código 1'));
  assert.ok(failed.message.includes('Error: oops'));

  const empty = classifyRunFailure({ ...base, jsonExists: true, exitCode: 0, project: 'chromium' });
  assert.strictEqual(empty.code, 'empty-report');
});

test('shellQuoteArg protege los argumentos que el shell interpretaría', () => {
  if (process.platform === 'win32') {
    assert.strictEqual(shellQuoteArg('npx'), 'npx');
    assert.strictEqual(shellQuoteArg('--reporter=line,json'), '--reporter=line,json');
    assert.strictEqual(shellQuoteArg('(?:uno|dos)'), '"(?:uno|dos)"');
    return;
  }
  assert.strictEqual(shellQuoteArg('npx'), 'npx');
  assert.strictEqual(shellQuoteArg('--reporter=line,json'), '--reporter=line,json');
  assert.strictEqual(shellQuoteArg('tests/a.spec.ts'), 'tests/a.spec.ts');
  // La alternancia del grep es exactamente lo que rompía el sh -c.
  assert.strictEqual(shellQuoteArg('(?:uno|dos)'), "'(?:uno|dos)'");
  assert.strictEqual(shellQuoteArg('/ruta con espacios/spec.ts'), "'/ruta con espacios/spec.ts'");
  assert.strictEqual(shellQuoteArg("it's"), "'it'\\''s'");
});

test('el grep con alternancia llega intacto al proceso (regresión del syntax error del shell)', async () => {
  const events = [];
  const fakeIo = { to: () => ({ emit(event, payload) { events.push({ event, payload }); } }), emit() {} };
  const root = tempDir('runlab-quote-');
  const reportsDir = path.join(root, 'reports');
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
const grepIndex = process.argv.indexOf('-g');
const grep = grepIndex === -1 ? '' : process.argv[grepIndex + 1];
if (grep !== '(?:uno|dos)') {
  fs.writeSync(2, 'grep llegó corrupto: ' + grep + '\\n');
  process.exit(3);
}
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
  config: { rootDir: ${JSON.stringify(root)} },
  suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: [
    { title: 'uno', file: 'a.spec.ts', tests: [{ status: 'expected', results: [{ status: 'passed', duration: 5, attachments: [] }] }] },
    { title: 'dos', file: 'a.spec.ts', tests: [{ status: 'expected', results: [{ status: 'passed', duration: 5, attachments: [] }] }] },
  ] }],
  stats: { expected: 2 },
}));
`);

  const result = await runTests(
    fakeIo, 'perfil-quote', ['a.spec.ts::uno', 'a.spec.ts::dos'], root,
    `node ${fakeScript}`, {}, {}, reportsDir, { project: 'chromium' },
  );

  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));
  assert.strictEqual(stored.summary.passed, 2, 'el proceso debe correr con el grep intacto');
  assert.ok(!events.some((e) => e.event === 'execution:warning'), 'sin diagnóstico cuando el reporte se parsea');
});

test('una corrida sin reporte emite execution:warning y explica la causa', async () => {
  const events = [];
  const fakeIo = { to: () => ({ emit(event, payload) { events.push({ event, payload }); } }), emit() {} };
  const root = tempDir('runlab-diag-');
  const reportsDir = path.join(root, 'reports');
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
fs.writeSync(2, 'Error: Project(s) chromium not found. Available projects: "inbond", "air-freight".\\n');
process.exit(1);
`);

  const result = await runTests(
    fakeIo, 'perfil-diag', ['a.spec.ts::uno'], root,
    `node ${fakeScript}`, {}, {}, reportsDir, { project: 'chromium' },
  );

  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));
  assert.strictEqual(stored.summary.errors, 1);
  const fabricated = stored.tests[0];
  assert.strictEqual(fabricated.status, 'error');
  assert.ok(fabricated.errorMsg.includes('El proyecto "chromium" no existe'), fabricated.errorMsg);
  assert.ok(fabricated.errorMsg.includes('"inbond", "air-freight"'));
  assert.ok(fabricated.output.includes('Project(s) chromium not found'));

  const warning = events.find((e) => e.event === 'execution:warning');
  assert.ok(warning, 'la corrida sin reporte debe avisar a la UI');
  assert.ok(warning.payload.message.includes('El proyecto "chromium" no existe'));
  assert.strictEqual(warning.payload.profileId, 'perfil-diag');
});

test('una corrida sin error pero sin reporte indica la ruta esperada', async () => {
  const fakeIo = { to: () => ({ emit() {} }), emit() {} };
  const root = tempDir('runlab-noreport-');
  const reportsDir = path.join(root, 'reports');
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
process.stdout.write('sin reporte\\n');
`);

  const result = await runTests(
    fakeIo, 'perfil-noreport', ['a.spec.ts::uno'], root,
    `node ${fakeScript}`, {}, {}, reportsDir, {},
  );

  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));
  const expectedPath = path.join(reportsDir, `${result.reportId}.result.json`);
  assert.ok(stored.tests[0].errorMsg.includes('no escribió el reporte JSON'), stored.tests[0].errorMsg);
  assert.ok(stored.tests[0].errorMsg.includes(expectedPath));
});

test('un comando de Playwright inexistente se explica en lugar del mensaje genérico', async () => {
  const fakeIo = { to: () => ({ emit() {} }), emit() {} };
  const root = tempDir('runlab-cmd-');
  const reportsDir = path.join(root, 'reports');

  const result = await runTests(
    fakeIo, 'perfil-cmd', ['a.spec.ts::uno'], root,
    'runlab-comando-inexistente-xyz', {}, {}, reportsDir, {},
  );

  const stored = JSON.parse(fs.readFileSync(path.join(reportsDir, `${result.reportId}.json`), 'utf-8'));
  const fabricated = stored.tests[0];
  assert.ok(fabricated.errorMsg.includes('no se encontró en el servidor'), fabricated.errorMsg);
  assert.ok(/not found/i.test(fabricated.output));
});

// --- Variante docker: RUNLABQA_DOCKER_HOST --------------------------------

test('rewriteUrlHost cambia solo el host y preserva esquema, puerto y ruta', () => {
  assert.strictEqual(rewriteUrlHost('http://127.0.0.1:8990', 'host.docker.internal'), 'http://host.docker.internal:8990');
  assert.strictEqual(rewriteUrlHost('https://localhost:5000/app?x=1', '172.17.0.1'), 'https://172.17.0.1:5000/app?x=1');
  assert.strictEqual(rewriteUrlHost('http://localhost', 'h.example'), 'http://h.example');
  assert.strictEqual(rewriteUrlHost('no-es-url', 'h.example'), 'no-es-url');
});

test('buildDockerHostEnv reescribe API_URL y amplía no_proxy solo con la var presente', () => {
  const { env, host } = buildDockerHostEnv({
    RUNLABQA_DOCKER_HOST: 'host.docker.internal',
    API_URL: 'http://127.0.0.1:8990',
    BASE_URL: 'https://localhost:5000',
    no_proxy: 'localhost,127.0.0.1,::1',
  });
  assert.strictEqual(host, 'host.docker.internal');
  assert.strictEqual(env.API_URL, 'http://host.docker.internal:8990', 'sin barra final: global-setup concatena /authentication_token');
  assert.strictEqual(env.BASE_URL, 'https://localhost:5000', 'BASE_URL no se toca: el origen lo resuelve el navegador y el CORS queda nativo');
  assert.strictEqual(env.no_proxy, 'localhost,127.0.0.1,::1,host.docker.internal');
  assert.strictEqual(env.NO_PROXY, 'localhost,127.0.0.1,::1,host.docker.internal', 'la variante ausente se siembra desde la otra');

  const native = buildDockerHostEnv({ API_URL: 'http://localhost:8990' });
  assert.strictEqual(native.host, '');
  assert.strictEqual(native.env.API_URL, 'http://localhost:8990');
  assert.strictEqual(native.env.NO_PROXY, undefined, 'sin la var no se toca nada');
});

test('resolveHostIp acepta IP literal y resuelve el localhost del sistema', async () => {
  assert.strictEqual(await resolveHostIp('172.17.0.1'), '172.17.0.1');
  assert.strictEqual(await resolveHostIp(''), '');
  const ip = await resolveHostIp('localhost');
  assert.ok(ip === '127.0.0.1' || ip === '::1', `se esperaba loopback, llegó "${ip}"`);
});

test('el wrapper de config reemplaza host-resolver-rules hacia el host en cada project', () => {
  const root = tempDir('runlab-resolver-');
  fs.writeFileSync(path.join(root, 'playwright.config.ts'), [
    'export default {',
    '  use: { ignoreHTTPSErrors: true },',
    '  projects: [',
    '    { name: "chromium", use: { channel: "chromium", launchOptions: { args: ["--host-resolver-rules=MAP localhost 127.0.0.1", "--foo"] } } },',
    '    { name: "logistic", use: { launchOptions: { args: [] } } },',
    '  ],',
    '};',
  ].join('\n'));

  const wrapper = createEvidenceConfigOverride(root, null, '172.17.0.1', 'host.docker.internal');
  assert.ok(wrapper && wrapper.endsWith('.ts'), 'se genera wrapper .ts para config .ts');
  const content = fs.readFileSync(wrapper, 'utf-8');
  assert.ok(content.includes('MAP localhost 172.17.0.1'), 'la regla apunta al host');
  assert.ok(content.includes('patchUse(p && p.use)'), 'parchea el use de cada project (ahí gana launchOptions)');
  assert.ok(content.includes('startsWith("--host-resolver-rules=")'), 'filtra la regla previa del kit');
  assert.ok(content.includes('const RUNLAB_DOCKER_HOST = "host.docker.internal"'), 'incluye el snippet post-dotenv');
  assert.ok(content.includes('process.env.API_URL = dm[1] + userinfo + RUNLAB_DOCKER_HOST + port + dm[3]'),
    'reescribe API_URL después de que dotenv cargó .env.test/.env');
  fs.unlinkSync(wrapper);

  const dockerOnly = createEvidenceConfigOverride(root, null, '', 'host.docker.internal');
  const dockerOnlyContent = fs.readFileSync(dockerOnly, 'utf-8');
  assert.ok(dockerOnlyContent.includes('RUNLAB_DOCKER_HOST'), 'solo con la var docker también hay wrapper');
  assert.ok(!dockerOnlyContent.includes('patchUse'), 'sin IP no se toca launchOptions');
  fs.unlinkSync(dockerOnly);

  const evidenceWrapper = createEvidenceConfigOverride(root, { screenshot: 'always' });
  const evidenceContent = fs.readFileSync(evidenceWrapper, 'utf-8');
  assert.ok(!evidenceContent.includes('patchUse'), 'sin regla se conserva el wrapper simple de evidencia');
  assert.ok(!evidenceContent.includes('RUNLAB_DOCKER_HOST'), 'en corrida nativa el wrapper no lleva lógica docker');
  fs.unlinkSync(evidenceWrapper);

  assert.strictEqual(createEvidenceConfigOverride(root, null), null, 'sin evidencia ni regla no hay wrapper');
});

test('readKitEnvValue lee el .env del kit con precedencia .env.test sobre .env', () => {
  const root = tempDir('runlab-kitenv-');
  fs.writeFileSync(path.join(root, '.env'), 'API_URL=http://127.0.0.1:8990\nRUNLABQA_DOCKER_HOST="host.docker.internal"\n');
  fs.writeFileSync(path.join(root, '.env.test'), 'API_URL=http://localhost:8990\n');

  assert.strictEqual(readKitEnvValue(root, 'API_URL'), 'http://localhost:8990', '.env.test gana (dotenv no pisa)');
  assert.strictEqual(readKitEnvValue(root, 'RUNLABQA_DOCKER_HOST'), 'host.docker.internal', 'comillas eliminadas');
  assert.strictEqual(readKitEnvValue(root, 'NO_EXISTE'), '');

  fs.unlinkSync(path.join(root, '.env.test'));
  assert.strictEqual(readKitEnvValue(root, 'API_URL'), 'http://127.0.0.1:8990', 'sin .env.test cae a .env');
  assert.strictEqual(readKitEnvValue('', 'API_URL'), '');
});

test('la corrida en variante docker aplica API_URL, no_proxy y el wrapper, y lo limpia al terminar', async () => {
  const fakeIo = { to: () => ({ emit() {} }), emit() {} };
  const events = [];
  fakeIo.to = () => ({ emit(ev, payload) { events.push({ ev, payload }); } });

  const root = tempDir('runlab-dockerhost-');
  const reportsDir = path.join(root, 'reports');
  fs.writeFileSync(path.join(root, 'playwright.config.ts'),
    'export default { projects: [{ name: "chromium", use: { launchOptions: { args: ["--host-resolver-rules=MAP localhost 127.0.0.1"] } } }] };\n');
  const probePath = path.join(root, 'env-probe.json');
  const fakeScript = path.join(root, 'fake-playwright.js');
  fs.writeFileSync(fakeScript, `
const fs = require('fs');
fs.writeFileSync(process.env.PROBE_FILE, JSON.stringify({
  api: process.env.API_URL,
  base: process.env.BASE_URL,
  noProxy: process.env.no_proxy,
}));
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
  config: { rootDir: ${JSON.stringify(root)} },
  suites: [],
  stats: {},
}));
`);

  const prevForce = process.env.RUNLABQA_IN_DOCKER;
  process.env.RUNLABQA_IN_DOCKER = '1';
  try {
    const result = await runTests(
      fakeIo, 'perfil-dockerhost', ['spec.spec.ts'], root,
      `node ${fakeScript}`, {
        RUNLABQA_DOCKER_HOST: 'host.docker.internal',
        PROBE_FILE: probePath,
        API_URL: 'http://127.0.0.1:8990',
        BASE_URL: 'https://localhost:5000',
        no_proxy: 'localhost,127.0.0.1,::1',
      }, {}, reportsDir, {},
    );
    assert.ok(result, 'la corrida termina');

    const probe = JSON.parse(fs.readFileSync(probePath, 'utf-8'));
    assert.strictEqual(probe.api, 'http://host.docker.internal:8990');
    assert.strictEqual(probe.base, 'https://localhost:5000');
    assert.strictEqual(probe.noProxy, 'localhost,127.0.0.1,::1,host.docker.internal');

    const leftovers = fs.readdirSync(root).filter((f) => f.startsWith('.playwright.config.runlab-override.'));
    assert.deepStrictEqual(leftovers, [], 'el wrapper temporal se elimina al terminar');

    const lines = events.filter((e) => e.ev === 'test:output').map((e) => e.payload.line);
    assert.ok(lines.some((l) => l.includes('Variante docker') && l.includes('RUNLABQA_DOCKER_HOST=host.docker.internal')),
      'deja rastro en el log de la corrida');
  } finally {
    if (prevForce === undefined) delete process.env.RUNLABQA_IN_DOCKER;
    else process.env.RUNLABQA_IN_DOCKER = prevForce;
  }
});
