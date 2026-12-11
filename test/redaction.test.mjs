import assert from 'node:assert/strict'
import test from 'node:test'
import { redactAttributes, redactString } from '../lib/redact.mjs'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { mcpClient, toolError } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

test('T3-03 redacts nested secrets, picture queries and optional location values', () => {
  const input = {
    friendly_name: 'Camera Bearer synthetic_header',
    access_token: 'fixture', secretNote: 'fixture', password: 'fixture', passwd: 'fixture',
    apiKey: 'fixture', Authorization: 'fixture', credential: 'fixture',
    entity_picture: '/camera/test?token=fixture#image',
    latitude: 1.25, longitude: -2.5, gps_accuracy: 10,
    nested: [{ info: TEST_TOKEN, picture: 'kept' }],
  }
  const marker = '[REDACTED]'
  const expected = {
    friendly_name: 'Camera ' + marker,
    access_token: marker, secretNote: marker, password: marker, passwd: marker,
    apiKey: marker, Authorization: marker, credential: marker,
    entity_picture: '/camera/test',
    latitude: marker, longitude: marker, gps_accuracy: marker,
    nested: [{ info: marker, picture: 'kept' }],
  }
  assert.deepEqual(redactAttributes(input, { token: TEST_TOKEN }), expected)
  assert.deepEqual(redactAttributes(input, { token: TEST_TOKEN, redactLocation: false }), {
    ...expected, latitude: 1.25, longitude: -2.5, gps_accuracy: 10,
  })
  assert.equal(redactString('bearer\tsynthetic_header and ' + TEST_TOKEN, TEST_TOKEN), marker + ' and ' + marker)
  assert.equal(input.access_token, 'fixture')
})

test('T3-04 a denied write never logs the synthetic service body', async t => {
  const ha = await mockHa()
  t.after(ha.close)
  const child = mcpClient(t, { HA_URL: ha.url, HA_TOKEN: TEST_TOKEN, HA_LOG_LEVEL: 'debug' })
  const marker = 'synthetic_message_body_for_log_checks'
  toolError(await child.call('ha_call_service', {
    domain: 'shopping_list', service: 'add_item', body: JSON.stringify({ name: marker }),
  }), 'policy_read_only')
  await child.close()
  assert.equal(ha.requests.length, 0)
  assert.ok(!child.stderr.includes(marker))
  assert.ok(!child.stdout.includes(marker))
})
