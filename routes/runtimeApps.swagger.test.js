const { test } = require('node:test');
const assert = require('node:assert');
const spec = require('../swagger');

function collectKeys(value, keys = new Set()) {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, keys));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k);
      collectKeys(v, keys);
    }
  }
  return keys;
}

test('swagger documenta runtime apps y runtime:apps-status sin exponer secretos', () => {
  assert.ok(spec.paths['/api/runtime/apps/status']);
  assert.ok(spec.paths['/api/runtime/apps/check']);
  assert.ok(spec.paths['/api/runtime/apps/check/{id}']);
  assert.ok(spec.paths['/api/runtime/apps/{id}/start']);
  assert.ok(spec.paths['/api/runtime/apps/{id}/stop']);
  assert.ok(spec.paths['/api/runtime/apps/start-all']);
  assert.ok(spec.paths['/api/runtime/apps/stop-all']);
  assert.ok(spec.components.schemas.RuntimeApp);
  assert.ok(spec.components.schemas.RuntimeAppStatus);
  assert.ok(spec.components.schemas.RuntimeAppsSnapshot);
  assert.ok(spec.components.schemas.RuntimeAppsActionResult);

  const sensitive = new Set(['env', 'token', 'tokens', 'secret', 'secrets', 'password', 'credentials']);
  for (const name of ['RuntimeApp', 'RuntimeAppStatus', 'RuntimeAppsSnapshot', 'RuntimeAppsActionResult']) {
    const schema = spec.components.schemas[name];
    const keys = collectKeys(schema);
    for (const key of sensitive) {
      assert.ok(!keys.has(key), `${name} no debe exponer ${key}`);
    }
    assert.strictEqual(JSON.stringify(schema).includes('envPath') && name !== 'Config', false);
  }
  assert.match(spec.info.description, /runtime:apps-status/);
});
