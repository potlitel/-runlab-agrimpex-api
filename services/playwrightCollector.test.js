const { test } = require('node:test');
const assert = require('node:assert');
const { extractTests } = require('./playwrightCollector');

function report(spec) {
  return {
    config: { rootDir: '/kit', projects: [{ name: 'chromium' }] },
    suites: [
      {
        title: 'a.spec.ts',
        file: 'a.spec.ts',
        specs: [spec],
      },
    ],
  };
}

test('extractTests conserva la descripción de spec.tests[].annotations', () => {
  const json = report({
    title: 'VP1: abre el modal',
    file: 'a.spec.ts',
    tests: [
      {
        projectName: 'chromium',
        annotations: [
          { type: 'description', description: '  Describe: vista previa. Prepara: Mariel. Verifica: sin descarga.  ' },
        ],
      },
    ],
  });

  const result = extractTests(json, '/kit');
  assert.equal(result.total, 1);
  assert.deepEqual(result.files, {
    'a.spec.ts': ['a.spec.ts::VP1: abre el modal'],
  });
  assert.deepEqual(result.descriptions, {
    'a.spec.ts::VP1: abre el modal':
      'Describe: vista previa. Prepara: Mariel. Verifica: sin descarga.',
  });
});

test('extractTests devuelve un mapa vacío cuando no hay anotaciones', () => {
  const json = report({
    title: 'test sin descripción',
    file: 'a.spec.ts',
    tests: [{ projectName: 'chromium', annotations: [] }],
  });

  const result = extractTests(json, '/kit');
  assert.equal(result.total, 1);
  assert.deepEqual(result.descriptions, {});
});

test('extractTests ignora descriptions vacías y anotaciones de otro tipo', () => {
  const json = report({
    title: 'test con anotaciones auxiliares',
    file: 'a.spec.ts',
    tests: [
      {
        projectName: 'chromium',
        annotations: [
          { type: 'issue', description: 'QY-123' },
          { type: 'description', description: '   ' },
        ],
      },
    ],
  });

  const result = extractTests(json, '/kit');
  assert.deepEqual(result.descriptions, {});
});

test('extractTests mapea test a proyectos sin romper el id', () => {
  const json = report({
    title: 'VP1: abre el modal',
    file: 'a.spec.ts',
    tests: [
      { projectName: 'chromium', annotations: [] },
      { projectName: 'inbond', annotations: [] },
    ],
  });

  const result = extractTests(json, '/kit');
  assert.equal(result.total, 1);
  assert.deepEqual(result.files, {
    'a.spec.ts': ['a.spec.ts::VP1: abre el modal'],
  });
  assert.deepEqual(result.testProjects, {
    'a.spec.ts::VP1: abre el modal': ['chromium', 'inbond'],
  });
});

test('extractTests mapea cada entrada a su proyecto cuando Playwright lista por proyecto', () => {
  const json = {
    config: { rootDir: '/kit', projects: [{ name: 'chromium' }, { name: 'logistic' }] },
    suites: [
      {
        title: 'chromium',
        suites: [
          {
            title: 'a.spec.ts',
            file: 'a.spec.ts',
            specs: [
              {
                title: 'VP1: abre el modal',
                file: 'a.spec.ts',
                tests: [{ projectName: 'chromium', annotations: [] }],
              },
            ],
          },
        ],
      },
      {
        title: 'logistic',
        suites: [
          {
            title: 'a.spec.ts',
            file: 'a.spec.ts',
            specs: [
              {
                title: 'VP1: abre el modal',
                file: 'a.spec.ts',
                tests: [{ projectName: 'logistic', annotations: [] }],
              },
            ],
          },
        ],
      },
    ],
  };

  const result = extractTests(json, '/kit');
  assert.equal(result.total, 2);
  assert.deepEqual(result.testProjects, {
    'a.spec.ts::chromium › VP1: abre el modal': ['chromium'],
    'a.spec.ts::logistic › VP1: abre el modal': ['logistic'],
  });
});
