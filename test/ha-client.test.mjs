import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig } from '../lib/config.mjs'
import { createHaClient } from '../lib/ha-client.mjs'
import { assertLoopbackUrl, TEST_TOKEN } from './helpers/fixtures.mjs'
import { mcpClient, toolError } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

function haEnv(ha, overrides = {}) {
  assertLoopbackUrl(ha.url)
  return { HA_URL: ha.url, HA_TOKEN: TEST_TOKEN, ...overrides }
}

test('T4-01 reads stay under the fixed origin and configured path prefix', async t => {
  for (const prefix of ['', '/proxy/ha', '/proxy%20ha']) {
    const ha = await mockHa({ prefix })
    t.after(ha.close)
    const child = mcpClient(t, haEnv(ha, { HA_URL: ha.url + '///' }))
    const list = await child.call('ha_get_states', {})
    assert.match(list.content[0].text, /当前共 9 个实体/)
    const state = await child.call('ha_get_states', { entity_id: 'light.test_lamp' })
    assert.equal(state.content[0].text.split('\n')[0], '• Test lamp (light.test_lamp): on')
    assert.deepEqual(ha.requests.map(request => request.path), [
      prefix + '/api/states', prefix + '/api/states/light.test_lamp',
    ])
    await child.close()
  }
})

test('T4-02 malformed identifiers and disabled writes send zero outbound requests', async t => {
  const ha = await mockHa()
  t.after(ha.close)
  const child = mcpClient(t, haEnv(ha, { HA_DRY_RUN: 'true' }))
  const baseWrite = { domain: 'light', service: 'turn_on' }
  for (const value of ['Light.test_lamp', 'light.test lamp', 'light/test_lamp', 'light.' + 'x'.repeat(123), 12, '', 'light.test_lamp\n']) {
    toolError(await child.call('ha_get_states', { entity_id: value }), 'invalid_argument')
  }
  for (const value of ['Uppercase', 'two words', 'two/words', 'x'.repeat(65), false, '']) {
    for (const key of ['domain', 'service']) {
      toolError(await child.call('ha_call_service', { ...baseWrite, [key]: value }), 'invalid_argument')
    }
  }
  const denied = await child.call('ha_call_service', {
    ...baseWrite, body: { entity_id: 'light.test_lamp' },
  })
  assert.equal(toolError(denied, 'policy_read_only').retryable, false)
  assert.equal(ha.requests.length, 0)
})

test('T4-03 redirect refusal leaves the second loopback mock untouched', async t => {
  const sink = await mockHa()
  t.after(sink.close)
  const ha = await mockHa({ reply: () => ({ redirect: sink.url + '/api/states' }) })
  t.after(ha.close)
  const child = mcpClient(t, haEnv(ha))
  toolError(await child.call('ha_get_states', {}), 'ha_redirect_blocked')
  assert.equal(ha.requests.length, 1)
  assert.equal(sink.requests.length, 0)
})

test('T4-04 maps upstream statuses and bounds the redacted HA 400 message', async t => {
  const cases = new Map([
    [401, 'ha_auth_failed'], [403, 'ha_auth_failed'], [404, 'ha_not_found'],
    [400, 'ha_bad_request'], [500, 'ha_server_error'],
  ])
  const message = 'invalid fixture Bearer ' + TEST_TOKEN + ' ' + 'x'.repeat(400)
  const ha = await mockHa({
    reply: request => ({ status: Number(request.path.split('_').at(-1)), json: { message } }),
  })
  t.after(ha.close)
  const child = mcpClient(t, haEnv(ha))
  for (const [status, code] of cases) {
    const result = await child.call('ha_get_states', { entity_id: 'sensor.test_' + status })
    const failure = toolError(result, code)
    assert.ok(!result.content[0].text.includes(TEST_TOKEN))
    if (status === 400) {
      assert.equal(failure.details.upstream_message.length, 300)
      assert.match(failure.details.upstream_message, /^invalid fixture \[REDACTED\]/)
    }
    else {
      assert.deepEqual(failure.details, {})
    }
  }
  await child.close()
  assert.ok(!child.stderr.includes('invalid fixture'))
  assert.equal(ha.requests.length, cases.size)
})

test('T4-05 timeouts cover slow body reads, writes with uncertain outcome, and cancellation', async t => {
  let cancelStarted
  const started = new Promise(resolve => { cancelStarted = resolve })
  const ha = await mockHa({
    reply: request => {
      if (request.path.endsWith('/sensor.test_cancel')) cancelStarted()
      return { bodyDelayMs: 2500, json: [] }
    },
  })
  t.after(ha.close)
  const env = haEnv(ha, { HA_TIMEOUT_MS: '1000' })
  const child = mcpClient(t, env)
  const client = createHaClient(loadConfig(env).config, { version: '1.0.0' })

  const read = child.call('ha_get_states', {})
  const write = assert.rejects(client.callService('light', 'turn_on', { entity_id: 'light.test_lamp' }), error => {
    assert.equal(error.code, 'ha_timeout')
    assert.deepEqual(error.details, { outcome_unknown: true })
    assert.equal(error.retryable, false)
    return true
  })

  const controller = new AbortController()
  const cancelled = assert.rejects(client.getStates('sensor.test_cancel', { signal: controller.signal }), {
    code: 'ha_timeout',
  })
  await started
  controller.abort()
  await Promise.all([write, cancelled])
  toolError(await read, 'ha_timeout')

  const posts = ha.requests.filter(request => request.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].headers['content-type'], 'application/json')
  assert.equal(ha.requests.length, 3)
})

test('T4-06 cancels an oversized chunked response before buffering the full stream', async t => {
  const limit = 65_536
  const chunk = '測'.repeat(8192)
  const maxChunks = 320
  let sentBytes = 0
  const ha = await mockHa({
    reply: () => ({
      stream: async function* (signal) {
        for (let i = 0; i < maxChunks; i++) {
          await delay(15, undefined, { signal })
          sentBytes += Buffer.byteLength(chunk)
          yield chunk
        }
      },
    }),
  })
  t.after(ha.close)
  const child = mcpClient(t, haEnv(ha, { HA_MAX_RESPONSE_BYTES: String(limit) }))
  toolError(await child.call('ha_get_states', {}), 'response_too_large')
  const atResponse = sentBytes
  await delay(120)
  assert.ok(sentBytes > limit)
  assert.ok(atResponse <= limit + 2 * Buffer.byteLength(chunk))
  assert.ok(sentBytes <= atResponse + Buffer.byteLength(chunk))
  assert.equal(ha.requests.length, 1)
  assert.ok(child.stdout.length < 2048)
})

test('T4-07 six simultaneous reads wait for at most four in flight', async t => {
  const ha = await mockHa({ reply: () => ({ delayMs: 120, json: [] }) })
  t.after(ha.close)
  const child = mcpClient(t, haEnv(ha))
  const replies = await Promise.all(Array.from({ length: 6 }, () => child.call('ha_get_states', {})))
  assert.equal(replies.filter(reply => !reply.isError).length, 6)
  assert.equal(ha.requests.length, 6)
  assert.equal(ha.peak, 4)
})

test('T4-08 sends the correct headers and redacts token echoes from tool output and logs', async t => {
  const ha = await mockHa({
    reply: () => ({
      json: { entity_id: 'light.test_lamp', state: TEST_TOKEN, attributes: { friendly_name: 'Bearer ' + TEST_TOKEN } },
    }),
  })
  t.after(ha.close)
  const child = mcpClient(t, haEnv(ha, { HA_LOG_LEVEL: 'debug' }))
  const result = await child.call('ha_get_states', { entity_id: 'light.test_lamp' })
  assert.equal(result.content[0].text.split('\n')[0], '• [REDACTED] (light.test_lamp): [REDACTED]')
  await child.close()

  assert.equal(ha.requests.length, 1)
  const { headers } = ha.requests[0]
  assert.ok(headers.authorization === 'Bearer ' + TEST_TOKEN)
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(headers['user-agent'], 'ha-mcp-server/' + version)
  assert.equal(headers['content-type'], undefined)
  assert.ok(!child.stdout.includes(TEST_TOKEN))
  assert.ok(!child.stderr.includes(TEST_TOKEN))
  assert.doesNotMatch(child.stderr, /Authorization|light\.test_lamp/i)
})
