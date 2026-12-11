import assert from 'node:assert/strict'
import test from 'node:test'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { childEnvironment, mcpClient } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

test('T1-01 refuses a non-loopback HA URL before spawning', t => {
  assert.throws(() => mcpClient(t, { HA_URL: 'https://ha.example.test' }), /loopback/)
  assert.throws(() => childEnvironment({ HA_URL: 'http://localhost:8123' }), /loopback/)
  assert.equal(childEnvironment({ HA_URL: 'http://[::1]:8123' }).HA_URL, 'http://[::1]:8123')
})

test('T1-02 child environment only contains variables set by the test', async t => {
  process.env.HA_HARNESS_AMBIENT = 'ambient_fixture'
  assert.deepEqual(childEnvironment({ HA_TOKEN: TEST_TOKEN }), { HA_TOKEN: TEST_TOKEN })
  assert.equal(Object.hasOwn(process.env, 'HA_HARNESS_AMBIENT'), false)

  const child = mcpClient(t)
  child.raw('malformed line\r\n')
  const reply = await child.initialize('2025-11-25', '\r\n')
  assert.equal(reply.result.serverInfo.name, 'ha-mcp-server')
})

test('T1-03 mock records requests and requires the synthetic token', async t => {
  const ha = await mockHa()
  t.after(ha.close)
  const denied = await fetch(ha.url + '/api/states')
  assert.equal(denied.status, 401)
  await denied.arrayBuffer()
  const body = JSON.stringify({ entity_id: 'light.test_lamp' })
  const accepted = await fetch(ha.url + '/api/services/light/turn_on', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TEST_TOKEN },
    body,
  })
  assert.equal(accepted.status, 200)
  await accepted.arrayBuffer()
  assert.equal(ha.requests.length, 2)
  assert.equal(ha.requests[1].method, 'POST')
  assert.equal(ha.requests[1].path, '/api/services/light/turn_on')
  assert.equal(ha.requests[1].body, body)
  assert.ok(ha.requests[1].headers.authorization === 'Bearer ' + TEST_TOKEN)
})

test('T1-04 redirect fixture reaches the sink only when followed', async t => {
  const sink = await mockHa()
  t.after(sink.close)
  const ha = await mockHa({ reply: () => ({ redirect: sink.url + '/fixture' }) })
  t.after(ha.close)
  const headers = { Authorization: 'Bearer ' + TEST_TOKEN }
  const first = await fetch(ha.url, { headers, redirect: 'manual' })
  assert.equal(first.status, 302)
  await first.arrayBuffer()
  assert.equal(sink.requests.length, 0)
  const followed = await fetch(ha.url, { headers })
  await followed.arrayBuffer()
  assert.equal(sink.requests.length, 1)
  assert.equal(sink.requests[0].headers.authorization, undefined)
})
