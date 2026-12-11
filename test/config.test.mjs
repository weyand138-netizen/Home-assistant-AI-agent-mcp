import assert from 'node:assert/strict'
import test from 'node:test'
import { loadConfig } from '../lib/config.mjs'
import { TEST_TOKEN } from './helpers/fixtures.mjs'

const base = { HA_URL: 'https://ha.example.test', HA_TOKEN: TEST_TOKEN }

test('T2-01 validates every setting and freezes the configuration', () => {
  const cases = [
    ['HA_URL', 'https://ha.example.test:8443/ha///', 'ftp://ha.example.test'],
    ['HA_TOKEN', '  ' + TEST_TOKEN + '\t', ''],
    ['HA_ALLOW_INSECURE_HTTP', 'TRUE', 'yes'],
    ['HA_TIMEOUT_MS', '1000', '999'],
    ['HA_POLICY_MODE', 'strict', 'safe'],
    ['HA_ALLOW_ACTIONS', 'light.turn_on:light.*,shopping_list.add_item', 'light.turn_on:switch.*'],
    ['HA_DRY_RUN', '0', 'sometimes'],
    ['HA_MAX_TARGETS', '25', '26'],
    ['HA_MAX_CALLS_PER_MINUTE', '600', '0'],
    ['HA_MAX_OUTPUT_CHARS', '100000', '100001'],
    ['HA_MAX_RESPONSE_BYTES', '65536', '33554433'],
    ['HA_LOG_LEVEL', 'debug', 'verbose'],
    ['HA_REDACT_LOCATION', '1', 'no'],
  ]
  for (const [key, valid, invalid] of cases) {
    assert.ok(loadConfig({ ...base, [key]: valid }).config, key + ' valid case')
    const result = loadConfig({ ...base, [key]: invalid })
    assert.equal(result.config, null, key + ' invalid case')
    assert.deepEqual(result.issues.map(issue => issue.variable), [key])
  }

  for (const invalidUrl of [
    'https://ha.example.test:0', 'https://ha.example.test:65536',
    'https://ha.example.test?', 'https://ha.example.test#',
    'https://fixture@ha.example.test', 'https://ha.example.test/space here',
  ]) {
    assert.equal(loadConfig({ ...base, HA_URL: invalidUrl }).config, null)
  }

  for (const invalidRule of [
    'Light.turn_on', 'light.turn_on:', 'light.turn_on:light.test lamp', 'light.turn_on,',
    'light.' + 'a'.repeat(64) + ':light.' + 'a'.repeat(46),
    Array(201).fill('light.turn_on').join(','),
  ]) {
    assert.equal(loadConfig({ ...base, HA_ALLOW_ACTIONS: invalidRule }).config, null)
  }

  const { config } = loadConfig(base)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowActions))
  assert.deepEqual({ ...config, token: undefined }, {
    origin: 'https://ha.example.test',
    host: 'ha.example.test',
    basePath: '',
    token: undefined,
    allowInsecureHttp: false,
    timeoutMs: 30000,
    policyMode: 'read-only',
    allowActions: [],
    dryRun: false,
    maxTargets: 5,
    maxCallsPerMinute: 30,
    maxOutputChars: 20000,
    maxResponseBytes: 8388608,
    servicesCacheTtlMs: 600000,
    logLevel: 'info',
    redactLocation: true,
  })
  const changed = loadConfig({
    ...base, HA_URL: 'https://ha.example.test/ha///', HA_POLICY_MODE: 'strict',
    HA_ALLOW_ACTIONS: 'light.turn_off:light.test_lamp, light.turn_off:light.test_lamp',
  }).config
  assert.equal(changed.basePath, '/ha')
  assert.equal(changed.policyMode, 'allowlist')
  assert.deepEqual(changed.allowActions, ['light.turn_off:light.test_lamp'])
})

test('T2-02 HTTP requires a private hostname category or an explicit opt-in', () => {
  for (const host of [
    '127.0.0.1', '[::1]', '10.0.0.1', '172.31.0.1', '192.168.0.1', '169.254.1.1',
    '[fc00::1]', '[fd00::1]', '[fe80::1]', 'hass.local', 'hass.lan', 'hass.home.arpa', 'hass',
  ]) {
    assert.ok(loadConfig({ ...base, HA_URL: 'http://' + host + ':8123' }).config, host)
  }
  for (const host of ['192.0.2.10', '203.0.113.5', 'ha.example.test', '172.32.0.1', '[2001:db8::1]']) {
    const env = { ...base, HA_URL: 'http://' + host + ':8123' }
    assert.equal(loadConfig(env).config, null)
    assert.ok(loadConfig({ ...env, HA_ALLOW_INSECURE_HTTP: '1' }).config)
  }
})

test('T2-03 rejects tokens with a prefix, inner whitespace, or excessive length without echoing values', () => {
  for (const token of ['Bearer ' + TEST_TOKEN, 'fixture secret', 'x'.repeat(4097), 'fixture_é']) {
    const result = loadConfig({ ...base, HA_TOKEN: token })
    assert.equal(result.config, null)
    assert.equal(result.issues[0].variable, 'HA_TOKEN')
    assert.ok(!JSON.stringify(result.issues).includes(token))
  }
  assert.ok(loadConfig({ ...base, HA_TOKEN: 'x'.repeat(4096) }).config)
})
