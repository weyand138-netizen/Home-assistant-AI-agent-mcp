import assert from 'node:assert/strict'
import test from 'node:test'
import { states, TEST_TOKEN } from './helpers/fixtures.mjs'
import { mockMcp, toolError } from './helpers/mcp-client.mjs'

const tool = 'ha_get_states'
const textOf = result => {
  assert.equal(result.isError, undefined)
  return result.content[0].text
}
const rows = text => text.split('\n').filter(line => line.startsWith('• '))
const attributeLine = text => JSON.parse(text.split('\n').find(line => line.startsWith('attributes: ')).slice(12))

test('T7-01 small unfiltered results retain the legacy bytes and upstream order', async t => {
  const { child, ha } = await mockMcp(t)
  const text = textOf(await child.call(tool))
  assert.equal(text, '当前共 ' + states.length + ' 个实体：\n' + states.map(state =>
    '• ' + (state.attributes.friendly_name || state.entity_id) + ' (' + state.entity_id + '): ' + state.state).join('\n'))
  assert.deepEqual(ha.requests.map(request => request.path), ['/api/states'])
})

test('T7-02 a 2,000-entity fixture paginates in sorted, disjoint windows', async t => {
  const fixture = Array.from({ length: 2000 }, (_, i) => ({
    entity_id: 'sensor.test_' + String(i).padStart(4, '0'), state: '20',
  }))
  const reversed = [...fixture].reverse()
  const { child } = await mockMcp(t, {}, { reply: () => ({ json: reversed }) })
  const page = textOf(await child.call(tool))
  const second = textOf(await child.call(tool, { offset: 50 }))
  assert.match(page, /^共匹配 2000 个实体，显示 1–50，next offset: 50/)
  assert.match(second, /^共匹配 2000 个实体，显示 51–100，next offset: 100/)
  for (const [text, offset] of [[page, 0], [second, 50]]) {
    assert.deepEqual(rows(text).map(line => line.match(/\(([^)]+)\)/)[1]),
      fixture.slice(offset, offset + 50).map(state => state.entity_id))
    assert.ok(text.length <= 20_000)
  }
  const empty = textOf(await child.call(tool, { offset: 2000 }))
  assert.match(empty, /显示 0，next offset: none/)
  assert.equal(rows(empty).length, 0)
})

test('T7-03 filters by domain, case-insensitive name or ID, and both combined', async t => {
  const { child, ha } = await mockMcp(t)
  assert.equal(rows(textOf(await child.call(tool, { domain: 'light' }))).length, 2)
  assert.equal(rows(textOf(await child.call(tool, { search: 'TEST_' }))).length, 9)
  assert.match(textOf(await child.call(tool, { domain: 'light', search: 'STRIP' })), /light\.test_strip/)
  assert.equal(rows(textOf(await child.call(tool, { domain: 'switch', search: 'Test lamp' }))).length, 0)
  const requests = ha.requests.length
  for (const args of [{ domain: 'Light' }, { search: 'x'.repeat(65) }, { limit: 0 }, { limit: 201 },
    { limit: 1.5 }, { offset: -1 }, { offset: 1.5 }, { attributes: [1] }, { attributes: Array(21).fill('a') }]) {
    toolError(await child.call(tool, args), 'invalid_argument')
  }
  assert.equal(ha.requests.length, requests)
})

test('T7-04 single reads return last_changed and sorted selectable attributes', async t => {
  const state = {
    entity_id: 'light.test_lamp', state: 'on', last_changed: '2026-01-01T00:00:00Z',
    attributes: { friendly_name: 'Test lamp', brightness: 123, sample: 6 },
  }
  const { child, ha } = await mockMcp(t, {}, {
    reply: request => ({ json: request.path === '/api/states' ? [state] : state }),
  })
  const full = textOf(await child.call(tool, { entity_id: state.entity_id }))
  assert.match(full, /^• Test lamp \(light\.test_lamp\): on\nlast_changed: 2026-01-01T00:00:00Z/)
  assert.match(full, /attributes: \{"brightness":123,"friendly_name":"Test lamp","sample":6\}$/)
  const selection = textOf(await child.call(tool, { entity_id: state.entity_id, attributes: ['brightness'] }))
  assert.deepEqual(attributeLine(selection), { brightness: 123 })
  const list = textOf(await child.call(tool, { attributes: ['brightness'] }))
  assert.deepEqual(rows(list), ['• Test lamp (light.test_lamp): on attributes: {"brightness":123}'])
  assert.deepEqual(ha.requests.map(request => request.path), [
    '/api/states/light.test_lamp', '/api/states/light.test_lamp', '/api/states',
  ])
})

test('T7-05 masks picture queries, secrets, and optional location data', async t => {
  const { child } = await mockMcp(t)
  const camera = textOf(await child.call(tool, { entity_id: 'camera.test_cam' }))
  assert.deepEqual(attributeLine(camera), { access_token: '[REDACTED]', entity_picture: '/fixture/camera' })
  const person = { entity_id: 'person.test_user' }
  assert.deepEqual(attributeLine(textOf(await child.call(tool, person))),
    { gps_accuracy: '[REDACTED]', latitude: '[REDACTED]', longitude: '[REDACTED]' })
  const visible = await mockMcp(t, { HA_REDACT_LOCATION: 'false' })
  assert.deepEqual(attributeLine(textOf(await visible.child.call(tool, person))),
    { gps_accuracy: 10, latitude: 1.25, longitude: -2.5 })

  const state = { entity_id: 'sensor.test_visible', state: 'on\nnext', attributes: { friendly_name: TEST_TOKEN } }
  const masked = await mockMcp(t, {}, { reply: () => ({ json: [state] }) })
  assert.equal(rows(textOf(await masked.child.call(tool, { search: TEST_TOKEN }))).length, 0)
  assert.deepEqual(rows(textOf(await masked.child.call(tool))), ['• [REDACTED] (sensor.test_visible): on next'])
  assert.ok(!masked.child.stdout.includes(TEST_TOKEN))
})

test('T7-06 caps single and list outputs and resumes the list without skipping rows', async t => {
  const fixture = [
    { entity_id: 'sensor.test_a', state: 'on', attributes: { note: 'a'.repeat(150) } },
    { entity_id: 'sensor.test_b', state: 'on', attributes: { note: 'x'.repeat(6000) } },
    { entity_id: 'sensor.test_c', state: 'on', attributes: { note: 'present' } },
  ]
  const { child } = await mockMcp(t, { HA_MAX_OUTPUT_CHARS: '1000' }, {
    reply: request => ({ json: request.path === '/api/states' ? fixture : fixture[1] }),
  })
  const single = textOf(await child.call(tool, { entity_id: fixture[1].entity_id }))
  const list = textOf(await child.call(tool, { attributes: ['note'] }))
  for (const text of [single, list]) {
    assert.match(text, /truncated: [1-9]\d* characters omitted\]$/)
    assert.ok(text.length <= 1000)
  }
  assert.match(list, /显示 1–1，next offset: 1/)
  const next = textOf(await child.call(tool, { attributes: ['note'], offset: 1 }))
  assert.match(next, /显示 2–2，next offset: 2/)
  assert.match(next, /sensor\.test_b/)
  assert.ok(next.length <= 1000)
  assert.match(textOf(await child.call(tool, { attributes: ['note'], offset: 2 })), /sensor\.test_c/)
})

test('T7-07 preserves ha_not_found on a missing single entity', async t => {
  const { child, ha } = await mockMcp(t)
  toolError(await child.call(tool, { entity_id: 'light.test_missing' }), 'ha_not_found')
  assert.deepEqual(ha.requests.map(request => request.path), ['/api/states/light.test_missing'])
})
