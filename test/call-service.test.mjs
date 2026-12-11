import assert from 'node:assert/strict'
import test from 'node:test'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { mockMcp, toolError } from './helpers/mcp-client.mjs'

const env = { HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp' }
const action = { domain: 'light', service: 'turn_on', body: { entity_id: 'light.test_lamp' } }
const shoppingList = { domain: 'shopping_list', service: 'add_item' }

test('T5-02 allowlisted single-entity call makes exactly one POST with the expected body', async t => {
  const { ha, child } = await mockMcp(t, env, {
    reply: () => ({ json: [{ attributes: { password: 'fixture_secret', friendly_name: 'Bearer ' + TEST_TOKEN } }] }),
  })
  const body = { entity_id: 'light.test_lamp', brightness: 42, fixture_note: 'synthetic_request_note' }
  const result = await child.call('ha_call_service', { ...action, body })
  assert.ok(!result.isError)
  assert.equal(ha.requests.length, 1)
  assert.equal(ha.requests[0].method, 'POST')
  assert.equal(ha.requests[0].path, '/api/services/light/turn_on')
  assert.deepEqual(JSON.parse(ha.requests[0].body), body)

  const returned = JSON.parse(result.content[0].text)
  assert.deepEqual(returned[0].attributes, { password: '[REDACTED]', friendly_name: '[REDACTED]' })
  await child.close()
  assert.ok(!child.stdout.includes(TEST_TOKEN) && !child.stderr.includes(TEST_TOKEN))
  assert.doesNotMatch(child.stderr, /synthetic_request_note|fixture_secret|Authorization/i)
})

test('T5-12 a targetless rule permits omission only', async t => {
  const { ha, child } = await mockMcp(t, { ...env, HA_ALLOW_ACTIONS: 'shopping_list.add_item' })
  for (const target of ['light.test_lamp', '', []]) {
    toolError(await child.call('ha_call_service', {
      ...shoppingList, body: { name: 'fixture-item', entity_id: target },
    }), 'policy_target_not_allowed')
  }
  assert.equal(ha.requests.length, 0)
  assert.ok(!(await child.call('ha_call_service', { ...shoppingList, body: { name: 'fixture-item' } })).isError)
  assert.equal(ha.requests.length, 1)
  assert.deepEqual(JSON.parse(ha.requests[0].body), { name: 'fixture-item' })
})

test('T5-13 atomically limits write attempts and excludes denials and dry runs', async t => {
  const { ha, child } = await mockMcp(t, env)
  toolError(await child.call('ha_call_service', {
    ...action, body: { entity_id: 'light.test_strip' },
  }), 'policy_target_not_allowed')

  const replies = await Promise.all(Array.from({ length: 31 }, () => child.call('ha_call_service', action)))
  assert.equal(replies.filter(result => !result.isError).length, 30)
  const error = toolError(replies[30], 'rate_limited')
  assert.ok(Number.isInteger(error.details.retry_after_s))
  assert.ok(error.details.retry_after_s >= 1 && error.details.retry_after_s <= 60)
  assert.equal(ha.requests.length, 30)

  const dry = await mockMcp(t, { ...env, HA_MAX_CALLS_PER_MINUTE: '1', HA_DRY_RUN: 'true' })
  for (let i = 0; i < 31; i++) {
    const result = await dry.child.call('ha_call_service', action)
    assert.equal(JSON.parse(result.content[0].text).dry_run, true)
  }
  assert.equal(dry.ha.requests.length, 0)

  const { createWriteLimiter } = await import('../lib/ratelimit.mjs')
  let now = 10
  const limit = createWriteLimiter(1, () => now)
  limit.record()
  now += 59_001
  assert.equal(limit.retryAfter(), 1)
  now += 999
  assert.equal(limit.retryAfter(), 0)
})

test('T5-15 validates the object and legacy string bodies within byte and depth limits', async t => {
  const { ha, child } = await mockMcp(t, env)
  const list = await child.request('tools/list')
  const tool = list.result.tools.find(tool => tool.name === 'ha_call_service')
  assert.equal(tool.inputSchema.properties.body.type, 'object')
  const deep = { entity_id: 'light.test_lamp', nested: { a: { b: { c: { d: { e: {} } } } } } }
  for (const body of [
    [], null, 42, '[1,2]', 'null', '{"unfinished":', deep, JSON.stringify(deep),
    { entity_id: 'light.test_lamp', note: '測'.repeat(5500) }, ' '.repeat(16_385),
  ]) {
    toolError(await child.call('ha_call_service', { ...action, body }), 'invalid_argument')
  }
  assert.equal(ha.requests.length, 0)

  const body = { ...action.body, detail: { a: [{ b: { c: { d: '' } } }] } }
  for (const input of [body, JSON.stringify(body)]) {
    assert.ok(!(await child.call('ha_call_service', { ...action, body: input })).isError)
  }
  assert.equal(ha.requests.length, 2)
  assert.deepEqual(ha.requests.map(request => JSON.parse(request.body)), [body, body])
  const atLimit = { ...action.body, note: '' }
  atLimit.note = 'x'.repeat(16_384 - Buffer.byteLength(JSON.stringify(atLimit)))
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), 16_384)
  toolError(await child.call('ha_call_service', {
    ...action, body: { ...atLimit, note: atLimit.note + 'x' },
  }), 'invalid_argument')
  assert.equal(ha.requests.length, 2)
  assert.ok(!(await child.call('ha_call_service', { ...action, body: atLimit })).isError)
  assert.equal(ha.requests.length, 3)
  assert.equal(Buffer.byteLength(ha.requests[2].body), 16_384)
})

test('T5-16 top-level entity_id gets a targeted hint and credentials are still rejected', async t => {
  const { ha, child } = await mockMcp(t, env)
  const error = toolError(await child.call('ha_call_service', {
    ...action, entity_id: 'light.test_lamp',
  }), 'invalid_argument')
  assert.equal(error.hint, 'put entity_id inside body')
  for (const override of [{ url: ha.url }, { token: TEST_TOKEN }]) {
    toolError(await child.call('ha_call_service', { ...action, ...override }), 'unsupported_argument')
  }
  assert.equal(ha.requests.length, 0)
})

test('T5-17 service dictionary metadata cannot grant or veto authorization', async t => {
  const { ha, child } = await mockMcp(t, {
    HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'fixture_domain.test_action:light.test_lamp',
  })
  const lookup = await child.call('ha_lookup_service', shoppingList)
  assert.match(lookup.content[0].text, /shopping_list\.add_item/)
  toolError(await child.call('ha_call_service', { ...shoppingList, body: { name: 'test-item' } }), 'policy_not_allowed')
  assert.deepEqual(ha.requests.map(request => request.method + ' ' + request.path), ['GET /api/services'])
  assert.ok(!(await child.call('ha_call_service', {
    domain: 'fixture_domain', service: 'test_action', body: action.body,
  })).isError)
  assert.deepEqual(ha.requests.map(request => request.method + ' ' + request.path), [
    'GET /api/services', 'POST /api/services/fixture_domain/test_action',
  ])
})
