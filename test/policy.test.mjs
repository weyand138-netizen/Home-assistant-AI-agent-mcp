import assert from 'node:assert/strict'
import test from 'node:test'
import { loadConfig } from '../lib/config.mjs'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { mockMcp, toolError } from './helpers/mcp-client.mjs'

test('T5-01 default read-only blocks the write while still permitting state reads', async t => {
  const { ha, child } = await mockMcp(t)
  const result = await child.call('ha_call_service', {
    domain: 'light', service: 'turn_on', body: { entity_id: 'light.test_lamp' },
  })
  const error = toolError(result, 'policy_read_only')
  assert.match(error.hint, /HA_POLICY_MODE=allowlist/)
  assert.match(error.hint, /HA_ALLOW_ACTIONS/)
  assert.equal(ha.requests.length, 0)

  const state = await child.call('ha_get_states', { entity_id: 'sensor.test_temp' })
  assert.match(state.content[0].text, /sensor\.test_temp/)
  assert.deepEqual(ha.requests.map(request => request.method), ['GET'])
})

test('T5-09 allows same-domain low-risk wildcards and rejects invalid wildcard config', async t => {
  const { ha, child } = await mockMcp(t, {
    HA_POLICY_MODE: 'strict', HA_ALLOW_ACTIONS: 'light.turn_off:light.*,light.turn_off:light.*',
  })
  const args = { domain: 'light', service: 'turn_off', body: { entity_id: 'light.test_strip' } }
  assert.ok(!(await child.call('ha_call_service', args)).isError)
  assert.equal(ha.requests.length, 1)
  await child.close()
  const startup = child.stderr.trim().split('\n').map(line => JSON.parse(line)).find(line => line.event === 'startup')
  assert.equal(startup.rule_count, 1)

  for (const rule of ['light.turn_off:switch.*', 'lock.unlock:lock.*', 'lock.unlock']) {
    const invalid = await mockMcp(t, { HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: rule })
    const error = toolError(await invalid.child.call('ha_call_service', args), 'config_invalid')
    assert.ok(error.details.issues.some(issue => issue.variable === 'HA_ALLOW_ACTIONS'))
    assert.ok(!invalid.child.stdout.includes(rule))
    assert.equal(invalid.ha.requests.length, 0)
    await invalid.child.close()
  }
})

test('T5-10 evaluates the target domain and requires an exact high-risk rule', async t => {
  const args = { domain: 'homeassistant', service: 'turn_off', body: { entity_id: 'lock.test_front_door' } }
  const withoutLock = await mockMcp(t, {
    HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'homeassistant.turn_off:homeassistant.*,homeassistant.turn_off:light.test_lamp',
  })
  const error = toolError(await withoutLock.child.call('ha_call_service', args), 'policy_target_not_allowed')
  assert.deepEqual(error.details.entity_ids, ['lock.test_front_door'])
  assert.equal(withoutLock.ha.requests.length, 0)

  const withLock = await mockMcp(t, {
    HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'homeassistant.turn_off:lock.test_front_door',
  })
  assert.ok(!(await withLock.child.call('ha_call_service', args)).isError)
  assert.equal(withLock.ha.requests.length, 1)
  assert.equal(withLock.ha.requests[0].path, '/api/services/homeassistant/turn_off')
  assert.deepEqual(JSON.parse(withLock.ha.requests[0].body), args.body)
})

test('T5-11 validates every hard deny and refuses each call even with a listed rule', async t => {
  const actions = [
    'homeassistant.stop', 'homeassistant.restart', 'homeassistant.reload_all',
    'homeassistant.reload_core_config', 'homeassistant.reload_config_entry',
    'homeassistant.reload_custom_templates', 'homeassistant.set_location',
    'camera.snapshot', 'camera.record', 'camera.play_stream',
    'scene.apply', 'scene.create', 'scene.delete', 'input_select.set_options',
    ...['recorder', 'backup', 'cloud', 'system_log', 'logger', 'conversation', 'hassio',
      'shell_command', 'python_script', 'pyscript', 'rest_command', 'mqtt'].map(domain => domain + '.fixture'),
  ]
  for (const action of actions) {
    const { config, issues } = loadConfig({
      HA_URL: 'http://127.0.0.1:8123', HA_TOKEN: TEST_TOKEN,
      HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: action + ':sensor.test_temp',
    })
    assert.equal(config, null, action)
    assert.deepEqual(issues.map(issue => issue.variable), ['HA_ALLOW_ACTIONS'])
  }
  const { ha, child } = await mockMcp(t, {
    HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: actions.map(action => action + ':sensor.test_temp').join(','),
  })
  for (const action of actions) {
    const [domain, service] = action.split('.')
    const error = toolError(await child.call('ha_call_service', {
      domain, service, body: { entity_id: 'sensor.test_temp' },
    }), 'policy_hard_denied')
    assert.equal(error.details.service, action)
    assert.equal(error.retryable, false)
  }
  assert.equal(ha.requests.length, 0)
})

test('T5-14 dry run describes an authorized write and obeys read-only and config checks', async t => {
  const args = { domain: 'light', service: 'turn_on', body: { entity_id: 'light.test_lamp' } }
  const { ha, child } = await mockMcp(t, {
    HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp', HA_DRY_RUN: 'true',
  })
  const result = await child.call('ha_call_service', args)
  assert.ok(!result.isError)
  assert.deepEqual(JSON.parse(result.content[0].text), {
    ok: true, dry_run: true, would_call: 'light.turn_on', entity_ids: ['light.test_lamp'],
  })
  toolError(await child.call('ha_call_service', {
    ...args, body: { entity_id: 'light.test_strip' },
  }), 'policy_target_not_allowed')
  assert.equal(ha.requests.length, 0)

  const readOnly = await mockMcp(t, { HA_DRY_RUN: 'true', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp' })
  toolError(await readOnly.child.call('ha_call_service', args), 'policy_read_only')
  assert.equal(readOnly.ha.requests.length, 0)

  const invalid = await mockMcp(t, {
    HA_TOKEN: '', HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp', HA_DRY_RUN: 'true',
  })
  toolError(await invalid.child.call('ha_call_service', args), 'config_invalid')
  toolError(await invalid.child.call('ha_call_service', { ...args, body: { entity_id: 'light.test_strip' } }), 'policy_target_not_allowed')
  assert.equal(invalid.ha.requests.length, 0)
})
