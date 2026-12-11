import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TEST_TOKEN } from './helpers/fixtures.mjs'
import { mcpClient, mockMcp } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const readStates = { name: 'ha_get_states', arguments: {} }
const writeService = {
  name: 'ha_call_service',
  arguments: {
    domain: 'light', service: 'turn_on',
    body: { entity_id: 'light.test_lamp', fixture_message: 'synthetic_cancelled_body' },
  },
}
const allowWrite = { HA_POLICY_MODE: 'allowlist', HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp' }

function rpcLine(message, separator = '\n') {
  return JSON.stringify({ jsonrpc: '2.0', ...message }) + separator
}

function rpcError(message, id, code) {
  assert.equal(message?.jsonrpc, '2.0')
  assert.equal(message.id, id)
  assert.equal(message.error?.code, code)
  assert.equal(Object.hasOwn(message, 'result'), false)
}

async function waitFor(condition) {
  const deadline = performance.now() + 2500
  while (!condition()) {
    assert.ok(performance.now() < deadline, 'Timed out waiting for the loopback request state')
    await delay(10)
  }
}

function slowHa() {
  const aborted = []
  return {
    aborted,
    reply(request, signal) {
      if (request.path.endsWith('light.test_lamp')) return undefined
      signal.addEventListener('abort', () => aborted.push(request.path), { once: true })
      return { delayMs: 4000 }
    },
  }
}

test('T6-01 negotiates the four legacy versions and validates initialize parameters', async t => {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const protocolVersion of [...versions, '1999-01-01', '2026-07-28']) {
    const { ha, child } = await mockMcp(t)
    const reply = await child.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
    assert.equal(reply.result?.protocolVersion, versions.includes(protocolVersion) ? protocolVersion : versions[0])
    assert.deepEqual(reply.result.capabilities, { tools: {} })
    assert.deepEqual(reply.result.serverInfo, { name: 'ha-mcp-server', version })
    assert.equal(ha.requests.length, 0)
    await child.close()
  }

  const { ha, child } = await mockMcp(t)
  for (const params of [undefined, {}, { protocolVersion: null }, { protocolVersion: 1 }]) {
    const reply = await child.request('initialize', params)
    rpcError(reply, reply.id, -32602)
  }
  const attempted = await child.request('tools/call', readStates)
  rpcError(attempted, attempted.id, -32600)
  assert.equal(ha.requests.length, 0)
})

test('T6-02 ping replies before initialization and after a silent initialized notification', async t => {
  const { ha, child } = await mockMcp(t)
  assert.deepEqual((await child.request('ping')).result, {})
  await child.initialize()
  child.raw(rpcLine({ method: 'notifications/fixture_unknown', params: { value: true } }))
  assert.deepEqual((await child.request('ping')).result, {})
  assert.equal(child.messages.length, 3)
  assert.equal(ha.requests.length, 0)
})

test('T6-03 gates tools/call until initialize succeeds and permits tools/list', async t => {
  const { ha, child } = await mockMcp(t, allowWrite)
  for (const params of [readStates, writeService]) {
    const blocked = await child.request('tools/call', params)
    rpcError(blocked, blocked.id, -32600)
    assert.equal(blocked.error.message, 'Server not initialized')
  }
  assert.equal((await child.request('tools/list')).result.tools.length, 3)
  assert.equal(ha.requests.length, 0)
  await child.initialize()
  assert.equal((await child.request('tools/call', readStates)).result.isError, undefined)
  assert.deepEqual(ha.requests.map(({ method }) => method), ['GET'])
})

test('T6-04 returns parse, request and params errors with zero downstream requests', async t => {
  const { ha, child } = await mockMcp(t, allowWrite)
  await child.initialize()
  const start = child.messages.length
  child.raw('invalid JSON fixture\n')
  child.raw(' \r\n')
  child.raw(JSON.stringify([{ jsonrpc: '2.0', id: 901, method: 'tools/call', params: writeService }]) + '\n')
  child.raw('null\n')
  child.raw(rpcLine({ id: {}, method: 'tools/call', params: writeService }))
  child.raw(rpcLine({ id: null, method: 'tools/call', params: writeService }))
  child.raw(rpcLine({ id: 1.25, method: 'tools/call', params: writeService }))
  child.raw(rpcLine({ id: 902, jsonrpc: '1.0', method: 'tools/call', params: writeService }))
  child.raw(rpcLine({ id: 903, method: false }))
  assert.deepEqual((await child.request('ping')).result, {})
  const errors = child.messages.slice(start, -1)
  assert.deepEqual(errors.map(message => message.error?.code), [
    -32700, -32700, -32600, -32600, -32600, -32600, -32600, -32600, -32600,
  ])
  for (const message of errors.slice(0, 7)) assert.equal(message.id, null)

  for (const params of [
    undefined, [], {}, { name: '' }, { name: 23 }, { name: readStates.name, arguments: null },
    { name: readStates.name, arguments: [] }, { name: readStates.name, arguments: 'fixture' },
  ]) {
    const reply = await child.request('tools/call', params)
    rpcError(reply, reply.id, -32602)
  }
  assert.equal(ha.requests.length, 0)
})

test('T6-05 distinguishes an unknown tool from an unknown method or modern discovery', async t => {
  const { ha, child } = await mockMcp(t)
  await child.initialize()
  const missingTool = await child.request('tools/call', { name: 'fixture_missing', arguments: {} })
  rpcError(missingTool, missingTool.id, -32602)
  for (const method of ['fixture/missing', 'server/discover']) {
    const reply = await child.request(method)
    rpcError(reply, reply.id, -32601)
  }
  assert.equal(ha.requests.length, 0)
})

test('T6-06 cancels in-flight reads and writes silently and logs uncertain writes without the body', async t => {
  const slow = slowHa()
  const { ha, child } = await mockMcp(t, allowWrite, slow)
  await child.initialize()

  for (const [id, params, method] of [['read-fixture', readStates, 'GET'], [901, writeService, 'POST']]) {
    child.raw(rpcLine({ id, method: 'tools/call', params }))
    await waitFor(() => ha.requests.some(request => request.method === method))
    child.raw(rpcLine({ method: 'notifications/cancelled', params: { requestId: id, reason: TEST_TOKEN } }))
    await waitFor(() => slow.aborted.length === (method === 'GET' ? 1 : 2))
    assert.deepEqual((await child.request('ping')).result, {})
    assert.ok(!child.messages.some(message => message.id === id))
  }

  child.raw(rpcLine({ method: 'notifications/cancelled', params: { requestId: 'fixture-unknown' } }))
  child.raw(rpcLine({ method: 'notifications/cancelled', params: { requestId: {} } }))
  const next = await child.request('tools/call', { ...readStates, arguments: { entity_id: 'light.test_lamp' } })
  assert.match(next.result.content[0].text, /light\.test_lamp/)
  await child.close()
  assert.deepEqual(ha.requests.map(({ method }) => method), ['GET', 'POST', 'GET'])
  assert.ok(!child.messages.some(({ id }) => id === 'read-fixture' || id === 901))
  assert.equal(child.messages.length, 4)
  const logs = child.stderr.trim().split('\n').map(line => JSON.parse(line))
  const ambiguous = logs.filter(log => log.outcome_unknown)
  assert.deepEqual(ambiguous.map(({ reqId, method, outcome_unknown }) => ({ reqId, method, outcome_unknown })), [
    { reqId: 901, method: 'POST', outcome_unknown: true },
  ])
  assert.ok(!child.stderr.includes(TEST_TOKEN) && !child.stdout.includes(TEST_TOKEN))
  assert.doesNotMatch(child.stderr, /synthetic_cancelled_body|Authorization/)
})

test('T6-07 caps input at 1 MiB of UTF-8 and discards the rest of an oversized frame', async t => {
  const { ha, child } = await mockMcp(t)
  await child.initialize()
  const prefix = '{"jsonrpc":"2.0","id":920,"method":"ping","params":{"note":"'
  const suffix = '"}}'
  const limit = 1_048_576
  const padding = limit - Buffer.byteLength(prefix + suffix)
  child.raw(prefix + '測'.repeat(Math.floor(padding / 3)) + 'x'.repeat(padding % 3) + suffix + '\n')
  assert.deepEqual((await child.request('ping')).result, {})
  assert.deepEqual(child.messages.find(message => message.id === 920)?.result, {})

  const before = child.messages.length
  const oversized = '{"jsonrpc":"2.0","id":921,"method":"tools/call","params":{"name":"ha_get_states"},"fixture":"'
  child.raw(oversized + '測'.repeat(Math.ceil(limit / 3)))
  child.raw('x'.repeat(4096) + '"}\n')
  assert.deepEqual((await child.request('ping')).result, {})
  assert.equal(child.messages.length - before, 2)
  rpcError(child.messages[before], null, -32600)
  assert.equal(ha.requests.length, 0)
})

test('T6-08 CRLF and split lines produce only newline-delimited JSON on stdout', async t => {
  const { ha, child } = await mockMcp(t)
  const line = rpcLine({ id: 'fixture-crlf', method: 'tools/list' }, '\r\n')
  child.raw(line.slice(0, -1))
  child.raw(line.slice(-1))
  await child.initialize(versions[0], '\r\n')
  assert.deepEqual((await child.request('ping', {}, '\r\n')).result, {})
  const lines = child.stdout.trimEnd().split('\n')
  assert.equal(lines.length, 3)
  assert.ok(lines.every(text => JSON.parse(text).jsonrpc === '2.0'))
  assert.equal(ha.requests.length, 0)
})

test('T6-09 aborts on shutdown, flushes stdio and reports synthetic fatal failures', { timeout: 16_000 }, async t => {
  const triggers = [
    { event: 'eof', code: 0 },
    { event: 'SIGINT', code: 0 },
    { event: 'SIGTERM', code: 0 },
    { event: 'uncaught_exception', code: 1, fault: 'throw new Error(' + JSON.stringify(TEST_TOKEN) + ')' },
    { event: 'unhandled_rejection', code: 1, fault: 'void Promise.reject(new Error(' + JSON.stringify(TEST_TOKEN) + '))' },
  ]
  for (const { event, code, fault } of triggers) {
    const slow = slowHa()
    const ha = await mockHa(slow)
    t.after(ha.close)
    const marker = 'notifications/fixture_lifecycle_' + event
    // Windows child_process.kill force-terminates children. Inject its Node event for those cases.
    const inject = fault ?? (process.platform === 'win32' && event !== 'eof'
      ? 'process.emit(' + JSON.stringify(event) + ')'
      : undefined)
    const preload = inject === undefined ? undefined : [
      "process.stdin.on('data', chunk => {",
      '  if (String(chunk).includes(' + JSON.stringify(marker) + ')) queueMicrotask(() => { ' + inject + ' })',
      '})',
    ].join('\n')
    const child = mcpClient(t, { HA_URL: ha.url, HA_TOKEN: TEST_TOKEN }, { preload })
    await child.initialize()
    child.raw(rpcLine({ id: 'fixture-shutdown', method: 'tools/call', params: readStates }))
    await waitFor(() => ha.requests.length === 1)
    const started = performance.now()
    if (event === 'eof') await child.close()
    else if (preload !== undefined) child.raw(rpcLine({ method: marker }))
    else assert.ok(child.signal(event))
    const result = await child.closed
    assert.deepEqual(result, { code, signal: null }, event)
    assert.ok(performance.now() - started < 1000, event + ' did not exit within 1 second')
    await waitFor(() => slow.aborted.length === 1)
    assert.equal(child.messages.length, 1)
    assert.ok(!child.stderr.includes(TEST_TOKEN))
    if (fault) {
      const records = child.stderr.trim().split('\n').map(line => JSON.parse(line))
      assert.ok(records.some(record => record.code === event && record.level === 'error'))
    }
  }
})

test('T6-10 annotates tools and exposes only policy mode and instructions', async t => {
  for (const env of [{}, allowWrite]) {
    const { ha, child } = await mockMcp(t, env)
    const setup = await child.initialize()
    const { instructions } = setup.result
    assert.match(instructions, new RegExp(env.HA_POLICY_MODE ?? 'read-only'))
    assert.match(instructions, /do not retry/i)
    assert.match(instructions, /work around/i)
    assert.ok(instructions.length <= 600)
    for (const secret of [ha.url, '127.0.0.1', TEST_TOKEN, 'light.turn_on', 'light.test_lamp']) {
      assert.ok(!instructions.includes(secret))
    }

    const result = (await child.request('tools/list')).result
    const annotations = Object.fromEntries(result.tools.map(tool => [tool.name, tool.annotations]))
    assert.deepEqual(annotations, {
      ha_call_service: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      ha_get_states: { readOnlyHint: true },
      ha_lookup_service: { readOnlyHint: true },
    })
    assert.equal(ha.requests.length, 0)
  }
})
