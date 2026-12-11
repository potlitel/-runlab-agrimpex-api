const { test } = require('node:test');
const assert = require('node:assert');

const { resolveDeployment } = require('./selfUpdate');

function repos(gitBackend = true, gitFrontend = true) {
  return [
    { key: 'backend', label: 'Backend', dir: '/api', git: gitBackend },
    { key: 'frontend', label: 'Frontend', dir: '/ui', git: gitFrontend },
  ];
}

test('git + desarrollo habilita la auto-actualización', () => {
  const deployment = resolveDeployment({
    repos: repos(),
    environment: 'development',
  });

  assert.strictEqual(deployment.mode, 'git');
  assert.strictEqual(deployment.canUpdate, true);
  assert.strictEqual(deployment.reason, undefined);
  assert.strictEqual(deployment.updateCommand, undefined);
  assert.strictEqual(deployment.gitRepos, 2);
  assert.strictEqual(deployment.totalRepos, 2);
});

test('git + producción queda deshabilitada sin opt-in', () => {
  const deployment = resolveDeployment({
    repos: repos(),
    environment: 'production',
  });

  assert.strictEqual(deployment.mode, 'git');
  assert.strictEqual(deployment.canUpdate, false);
  assert.match(deployment.reason, /RUNLABQA_ALLOW_SELF_UPDATE=true/);
  assert.strictEqual(deployment.updateCommand, 'docker compose up -d --build');
});

test('git + producción se habilita con RUNLABQA_ALLOW_SELF_UPDATE', () => {
  const deployment = resolveDeployment({
    repos: repos(),
    environment: 'production',
    allowSelfUpdate: true,
  });

  assert.strictEqual(deployment.mode, 'git');
  assert.strictEqual(deployment.canUpdate, true);
  assert.strictEqual(deployment.allowSelfUpdate, true);
});

test('sin checkouts git se detecta modo imagen y se deshabilita', () => {
  const deployment = resolveDeployment({
    repos: repos(false, false),
    environment: 'production',
  });

  assert.strictEqual(deployment.mode, 'image');
  assert.strictEqual(deployment.canUpdate, false);
  assert.strictEqual(deployment.gitRepos, 0);
  assert.match(deployment.reason, /imagen Docker/);
  assert.strictEqual(deployment.updateCommand, 'docker compose up -d --build');
});

test('un repo git y otro sin git se detecta mixto y nombra el que falta', () => {
  const deployment = resolveDeployment({
    repos: repos(true, false),
    environment: 'development',
  });

  assert.strictEqual(deployment.mode, 'mixed');
  assert.strictEqual(deployment.canUpdate, false);
  assert.match(deployment.reason, /Frontend/);
  assert.doesNotMatch(deployment.reason, /Backend/);
  assert.strictEqual(deployment.updateCommand, 'docker compose up -d --build');
});

test('RUNLABQA_DEPLOYMENT_MODE=image fuerza el modo aunque haya .git', () => {
  const deployment = resolveDeployment({
    repos: repos(),
    environment: 'development',
    forced: 'image',
  });

  assert.strictEqual(deployment.mode, 'image');
  assert.strictEqual(deployment.canUpdate, false);
  assert.strictEqual(deployment.forced, true);
});

test('RUNLABQA_DEPLOYMENT_MODE=git fuerza el intento aunque falte .git', () => {
  const deployment = resolveDeployment({
    repos: repos(false, false),
    environment: 'development',
    forced: 'git',
  });

  assert.strictEqual(deployment.mode, 'git');
  assert.strictEqual(deployment.canUpdate, true);
  assert.strictEqual(deployment.forced, true);
});

test('un valor desconocido de RUNLABQA_DEPLOYMENT_MODE vuelve a auto', () => {
  const deployment = resolveDeployment({
    repos: repos(),
    environment: 'development',
    forced: 'kubernetes',
  });

  assert.strictEqual(deployment.mode, 'git');
  assert.strictEqual(deployment.forced, false);
});
