import assert from 'node:assert/strict'
import test from 'node:test'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { mcpClient, toolError } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

test('T2-04 all schemas disallow per-call credentials and extra properties', async t => {
  const child = mcpClient(t)
  const { result } = await child.request('tools/list')
  assert.equal(result.tools.length, 3)
  for (const { inputSchema } of result.tools) {
    assert.equal(Object.hasOwn(inputSchema.properties, 'url'), false)
    assert.equal(Object.hasOwn(inputSchema.properties, 'token'), false)
    assert.equal(inputSchema.additionalProperties, false)
  }
})

test('T2-05 rejects overrides and other unknown arguments before any outbound request', async t => {
  const primary = await mockHa()
  const sink = await mockHa()
  t.after(primary.close)
  t.after(sink.close)
  const child = mcpClient(t, { HA_URL: primary.url, HA_TOKEN: TEST_TOKEN })
  const calls = [
    ['ha_get_states', {}],
    ['ha_call_service', { domain: 'light', service: 'turn_on' }],
    ['ha_lookup_service', { domain: 'shopping_list' }],
  ]
  for (const [name, args] of calls) {
    for (const override of [{ url: sink.url }, { url: primary.url }, { token: TEST_TOKEN }, { token: null }]) {
      const error = toolError(await child.call(name, { ...args, ...override }), 'unsupported_argument')
      assert.match(error.hint, /server env/)
    }
    toolError(await child.call(name, { ...args, extra: 'fixture' }), 'invalid_argument')
  }
  assert.equal(primary.requests.length, 0)
  assert.equal(sink.requests.length, 0)
})

test('T2-06 invalid config keeps stdio and static lookup available', async t => {
  const child = mcpClient(t, {
    HA_TOKEN: 'Bearer ' + TEST_TOKEN, HA_POLICY_MODE: 'allowlist',
    HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp',
  })
  assert.ok((await child.initialize()).result)
  assert.ok((await child.request('tools/list')).result)
  const lookup = await child.call('ha_lookup_service', { domain: 'shopping_list', service: 'add_item' })
  assert.match(lookup.content[0].text, /shopping_list\.add_item/)
  const reads = toolError(await child.call('ha_get_states', {}), 'config_invalid')
  assert.deepEqual(reads.details.issues.map(issue => issue.variable), ['HA_URL', 'HA_TOKEN'])
  toolError(await child.call('ha_call_service', { domain: 'light', service: 'turn_on', body: { entity_id: 'light.test_lamp' } }), 'config_invalid')
  await child.close()
  const logs = child.stderr.trim().split('\n').map(line => JSON.parse(line))
  const startup = logs.filter(line => line.reqId === null && line.code === 'config_invalid')
  assert.equal(startup.length, 1)
  assert.deepEqual(startup[0].variables, ['HA_URL', 'HA_TOKEN'])
  assert.ok(!child.stdout.includes(TEST_TOKEN))
  assert.ok(!child.stderr.includes(TEST_TOKEN))
})

test('T2-07 unknown HA settings produce a single warning containing names only', async t => {
  const ha = await mockHa()
  t.after(ha.close)
  const child = mcpClient(t, {
    HA_URL: ha.url, HA_TOKEN: TEST_TOKEN,
    HA_FIXTURE_TYPO: 'synthetic_private_value', HA_ANOTHER_TYPO: 'another_private_value',
  })
  await child.initialize()
  await child.close()
  assert.equal(child.stderr.split('\n').filter(line => line.includes('HA_FIXTURE_TYPO')).length, 1)
  assert.match(child.stderr, /HA_ANOTHER_TYPO/)
  assert.doesNotMatch(child.stderr, /private_value/)
})
