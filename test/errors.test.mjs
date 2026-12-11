import assert from 'node:assert/strict'
import test from 'node:test'
import { ERROR_CODES, HaMcpError, toToolResult } from '../lib/errors.mjs'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { mcpClient, toolError } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

test('T3-01 failure matrix keeps the sentinel and header out of both stdio streams', async t => {
  const upstream = {
    'sensor.test_auth': [401, 'ha_auth_failed'],
    'sensor.test_missing': [404, 'ha_not_found'],
    'sensor.test_server': [500, 'ha_server_error'],
  }
  const sink = await mockHa()
  t.after(sink.close)
  const ha = await mockHa({
    reply: request => {
      const entity = request.path.split('/').at(-1)
      if (entity === 'sensor.test_malformed') return { raw: 'Malformed Authorization: Bearer ' + TEST_TOKEN }
      if (entity === 'sensor.test_redirect') return { redirect: sink.url + '/api/states' }
      if (entity === 'sensor.test_timeout') return { bodyDelayMs: 2500 }
      if (entity === 'sensor.test_oversize') return { stream: ['x'.repeat(65_536), TEST_TOKEN] }
      if (entity === 'sensor.test_aborted') return { disconnect: true }
      const [status] = upstream[entity] ?? []
      return { status, json: { message: 'Authorization: Bearer ' + TEST_TOKEN } }
    },
  })
  t.after(ha.close)
  const child = mcpClient(t, {
    HA_URL: ha.url, HA_TOKEN: TEST_TOKEN, HA_TIMEOUT_MS: '1000', HA_MAX_RESPONSE_BYTES: '65536',
  })
  child.raw('malformed Authorization: Bearer ' + TEST_TOKEN + '\n')
  assert.ok((await child.initialize()).result)

  for (const [entity_id, [, code]] of Object.entries(upstream)) {
    toolError(await child.call('ha_get_states', { entity_id }), code)
  }
  toolError(await child.call('ha_get_states', { entity_id: 'sensor.test_malformed' }), 'ha_server_error')
  toolError(await child.call('ha_get_states', { entity_id: 'sensor.test_redirect' }), 'ha_redirect_blocked')
  toolError(await child.call('ha_get_states', { entity_id: 'sensor.test_timeout' }), 'ha_timeout')
  toolError(await child.call('ha_get_states', { entity_id: 'sensor.test_oversize' }), 'response_too_large')
  const aborted = toolError(await child.call('ha_get_states', { entity_id: 'sensor.test_aborted' }), 'ha_unreachable')
  assert.deepEqual(aborted.details, { host: '127.0.0.1' })
  const write = { domain: 'shopping_list', service: 'add_item' }
  toolError(await child.call('ha_call_service', { ...write, body: { name: TEST_TOKEN } }), 'policy_read_only')
  toolError(await child.call('ha_call_service', { ...write, body: '{"name":"' + TEST_TOKEN }), 'invalid_argument')
  toolError(await child.call('ha_call_service', write), 'policy_read_only')
  await child.close()

  assert.ok(!child.stdout.includes(TEST_TOKEN))
  assert.ok(!child.stderr.includes(TEST_TOKEN))
  assert.doesNotMatch(child.stdout + child.stderr, /Authorization/i)
  const logs = child.stderr.trim().split('\n').map(line => JSON.parse(line))
  for (const row of logs) {
    assert.ok(Number.isFinite(Date.parse(row.ts)))
    for (const key of ['level', 'event', 'reqId', 'tool']) assert.ok(Object.hasOwn(row, key))
  }
  assert.ok(logs.some(row => row.event === 'ha_request' && row.path === '/api/states/{entity_id}'))
  assert.ok(logs.some(row => row.event === 'policy_decision'))
  assert.equal(ha.requests.length, Object.keys(upstream).length + 5)
  assert.equal(sink.requests.length, 0)
})

test('T3-02 all catalog errors have a parseable 2 KiB envelope', () => {
  for (const code of ERROR_CODES) {
    const failure = new HaMcpError(code, {
      message: '合成'.repeat(2048),
      details: { fixture: 'long'.repeat(1000) },
    })
    const result = toToolResult(failure)
    const payload = toolError(result, code)
    assert.ok(Buffer.byteLength(result.content[0].text, 'utf8') <= 2048)
    assert.equal(typeof payload.message, 'string')
    assert.equal(typeof payload.retryable, 'boolean')
    assert.equal(typeof payload.hint, 'string')
    assert.deepEqual(payload.details, {})
  }
  const unexpected = toToolResult(new Error(TEST_TOKEN))
  toolError(unexpected, 'internal_error')
  assert.ok(!unexpected.content[0].text.includes(TEST_TOKEN))

  const denied = toToolResult(new HaMcpError('policy_read_only', { retryable: true }))
  const policy = toolError(denied, 'policy_read_only')
  assert.equal(policy.retryable, false)
  assert.match(policy.hint, /^Do not retry/)
})
