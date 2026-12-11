import assert from 'node:assert/strict'
import test from 'node:test'
import { mockMcp, toolError } from './helpers/mcp-client.mjs'

const action = { domain: 'light', service: 'turn_on' }
const lamp = 'light.test_lamp'
const strip = 'light.test_strip'
const call = (child, body) => child.call('ha_call_service', { ...action, body })
const oneRule = { HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp' }

test('T5-03 rejects a non-listed entity and requires a target for a targeted rule', async t => {
  const { ha, child } = await mockMcp(t, oneRule)
  const error = toolError(await call(child, { entity_id: strip }), 'policy_target_not_allowed')
  assert.deepEqual(error.details.entity_ids, [strip])
  for (const body of [undefined, {}, { entity_id: '' }, { entity_id: '  ' }, { entity_id: [] }]) {
    toolError(await call(child, body), 'missing_target')
  }
  assert.equal(ha.requests.length, 0)
})

test('T5-04 rejects an entire array if any entity is denied', async t => {
  const { ha, child } = await mockMcp(t, oneRule)
  const error = toolError(await call(child, { entity_id: [lamp, strip] }), 'policy_target_not_allowed')
  assert.deepEqual(error.details.entity_ids, [strip])
  assert.equal(ha.requests.length, 0)
})

test('T5-05 checks each comma-separated target and sends canonical, deduplicated IDs', async t => {
  const { ha, child } = await mockMcp(t, {
    ...oneRule, HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp,light.turn_on:light.test_strip',
  })
  toolError(await call(child, { entity_id: lamp + ', switch.test_plug' }), 'policy_target_not_allowed')
  assert.equal(ha.requests.length, 0)
  assert.ok(!(await call(child, { entity_id: ' ' + lamp + ', ' + strip + ', ' + lamp, brightness: 90 })).isError)
  assert.equal(ha.requests.length, 1)
  assert.deepEqual(JSON.parse(ha.requests[0].body), { entity_id: [lamp, strip], brightness: 90 })
})

test('T5-06 malformed entities are rejected before any request', async t => {
  const { ha, child } = await mockMcp(t, oneRule)
  for (const target of [
    'all', 'none', 'light.*', 'Light.test_lamp', 'light.test lamp', [lamp, 7],
    [lamp, ' '], [lamp + ', ' + strip], lamp + ',', null, true, 5, {},
  ]) {
    toolError(await call(child, { entity_id: target }), 'invalid_target')
  }
  assert.equal(ha.requests.length, 0)
})

test('T5-07 broad target keys are rejected even when empty or paired with an allowed entity', async t => {
  const { ha, child } = await mockMcp(t, oneRule)
  for (const [key, value] of Object.entries({ area_id: '', device_id: [], floor_id: null, label_id: 'test_label', target: {} })) {
    toolError(await call(child, { entity_id: lamp, [key]: value }), 'unsupported_target')
    toolError(await call(child, { entity_id: lamp, fixture: { [key]: value } }), 'unsupported_target')
  }
  toolError(await call(child, { entity_id: lamp, fixture: { entity_id: strip } }), 'unsupported_target')
  assert.equal(ha.requests.length, 0)
})

test('T5-08 limits the number of distinct normalized targets', async t => {
  const { ha, child } = await mockMcp(t, { ...oneRule, HA_MAX_TARGETS: '1' })
  toolError(await call(child, { entity_id: [lamp, strip] }), 'too_many_targets')
  assert.equal(ha.requests.length, 0)
  assert.ok(!(await call(child, { entity_id: [lamp, ' ' + lamp] })).isError)
  assert.equal(ha.requests.length, 1)
  assert.deepEqual(JSON.parse(ha.requests[0].body), { entity_id: lamp })
})
