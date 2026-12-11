import assert from 'node:assert/strict'
import test from 'node:test'
import { mcpClient, mockMcp, toolError } from './helpers/mcp-client.mjs'

const name = 'ha_lookup_service'
const textOf = result => {
  assert.equal(result.isError, undefined)
  return result.content[0].text
}
const actionRows = text => text.split('\n').filter(line => line.startsWith('服务: '))

test('T8-01 exact matches take priority, substrings combine, and misses are explicit', async t => {
  const child = mcpClient(t)
  const exact = textOf(await child.call(name, { domain: 'LIGHT', service: 'TURN_ON' }))
  assert.deepEqual(actionRows(exact), ['服务: light.turn_on'])
  assert.match(exact, /brightness \[可选\]/)

  const fuzzy = textOf(await child.call(name, { domain: 'Clim', service: 'TEMP' }))
  assert.deepEqual(actionRows(fuzzy), ['服务: climate.set_temperature'])
  const byService = textOf(await child.call(name, { service: 'set_hvac_mode' }))
  assert.deepEqual(actionRows(byService), ['服务: climate.set_hvac_mode'])

  const miss = textOf(await child.call(name, { domain: 'fixture_missing' }))
  assert.match(miss, /未找到匹配的服务/)
  assert.equal(actionRows(miss).length, 0)
  toolError(await child.call(name, { domain: 'bad domain' }), 'invalid_argument')
  toolError(await child.call(name, { service: 'turn-on' }), 'invalid_argument')
})

test('T8-02 a broad static lookup returns at most 25 matches', async t => {
  const child = mcpClient(t)
  const text = textOf(await child.call(name, {}))
  assert.equal(actionRows(text).length, 25)
  assert.match(text, /[1-9]\d* more matches omitted\./)
})

test('T8-03 lookup always identifies policy mode and labels built-in denials', async t => {
  const { child, ha } = await mockMcp(t, { HA_POLICY_MODE: 'allowlist' })
  const result = textOf(await child.call(name, { domain: 'homeassistant', service: 'restart' }))
  assert.match(result, /^服务端策略模式: allowlist\nMetadata only: listing a service here does not mean it can be called; calls are governed by server policy\./)
  assert.match(result, /服务: homeassistant\.restart \[blocked_by_server_policy\]/)
  assert.deepEqual(ha.requests.map(request => request.method + ' ' + request.path), ['GET /api/services'])

  const miss = textOf(await child.call(name, { domain: 'fixture_missing' }))
  assert.match(miss, /^服务端策略模式: allowlist\nMetadata only:/)
})

test('T8-04 metadata search does not alter write authorization', async t => {
  const { child, ha } = await mockMcp(t, {
    HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp',
  })
  assert.match(textOf(await child.call(name, { domain: 'switch', service: 'turn_on' })), /switch\.turn_on/)
  toolError(await child.call('ha_call_service', {
    domain: 'switch', service: 'turn_on', body: { entity_id: 'switch.test_plug' },
  }), 'policy_not_allowed')
  toolError(await child.call('ha_call_service', {
    domain: 'light', service: 'turn_on', body: { entity_id: 'light.test_strip' },
  }), 'policy_target_not_allowed')
  assert.deepEqual(ha.requests.map(request => request.method + ' ' + request.path), ['GET /api/services'])
})

test('T8-05 static lookup works with no HA URL or token', async t => {
  const child = mcpClient(t)
  const result = textOf(await child.call(name, { domain: 'switch' }))
  assert.match(result, /^服务端策略模式: read-only/)
  assert.deepEqual(actionRows(result), ['服务: switch.turn_on', '服务: switch.turn_off', '服务: switch.toggle'])
  toolError(await child.call(name, { domain: 'switch', url: 'http://127.0.0.1:8123' }), 'unsupported_argument')
})
