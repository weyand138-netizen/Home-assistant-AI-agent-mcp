import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assertLoopbackUrl, TEST_TOKEN } from './fixtures.mjs'
import { mockHa } from './mock-ha.mjs'

const entryPoint = new URL('../../ha-mcp-server.mjs', import.meta.url)
const requestTimeoutMs = 8_000

export function childEnvironment(overrides = {}) {
  for (const key of Object.keys(process.env)) {
    if (/^HA_/i.test(key)) delete process.env[key]
  }
  const env = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
  for (const [key, value] of Object.entries(env)) {
    if (!/^HA_[A-Z0-9_]+$/.test(key) || typeof value !== 'string') {
      throw new Error('Only explicit, string-valued HA test variables are supported')
    }
    if (key === 'HA_URL' && value !== '') assertLoopbackUrl(value)
  }
  return env
}

export function mcpClient(t, env, { preload } = {}) {
  const nodeArgs = preload === undefined
    ? [fileURLToPath(entryPoint)]
    : ['--input-type=module', '--eval', 'import ' + JSON.stringify(entryPoint.href) + '\n' + preload]
  const child = spawn(process.execPath, nodeArgs, {
    env: childEnvironment(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const pending = new Map()
  const messages = []
  let ready
  let seq = 0
  let stdout = ''
  let stderr = ''
  let remainder = ''
  let exited = false

  function failPending(error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
  }

  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk
    remainder += chunk
    const lines = remainder.split('\n')
    remainder = lines.pop()
    for (const line of lines) {
      let message
      try {
        message = JSON.parse(line)
      }
      catch {
        failPending(new Error('The MCP child wrote a non-JSON line to stdout'))
        continue
      }
      messages.push(message)
      const request = pending.get(message?.id)
      if (request) {
        pending.delete(message.id)
        clearTimeout(request.timer)
        request.resolve(message)
      }
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdin.on('error', failPending)
  child.on('error', failPending)
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => {
      exited = true
      failPending(new Error('The MCP child exited before replying'))
      resolve({ code, signal })
    })
  })

  async function close() {
    if (exited) return closed
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), requestTimeoutMs)
    try {
      return await closed
    }
    finally {
      clearTimeout(timer)
    }
  }

  function request(method, params, separator = '\n') {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Timed out waiting for MCP response'))
      }, requestTimeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + separator)
    })
  }

  function initialize(protocolVersion = '2025-11-25', separator = '\n') {
    ready ??= request('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'test-fixture', version: '1' },
    }, separator).then(reply => {
      if (!reply.result) throw new Error('The MCP fixture could not initialize')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + separator)
      return reply
    })
    return ready
  }

  t.after(close)
  return {
    get stdout() { return stdout },
    get stderr() { return stderr },
    messages,
    closed,
    close,
    initialize,
    request,
    signal(signal) { return child.kill(signal) },
    raw(line) { child.stdin.write(line) },
    async call(name, args) {
      await initialize()
      const reply = await request('tools/call', { name, arguments: args })
      if (reply.error) throw new Error('Unexpected JSON-RPC error')
      return reply.result
    },
  }
}

export async function mockMcp(t, env = {}, options) {
  const ha = await mockHa(options)
  t.after(ha.close)
  return { ha, child: mcpClient(t, { HA_URL: ha.url, HA_TOKEN: TEST_TOKEN, ...env }) }
}

export function toolError(result, code) {
  assert.equal(result.isError, true)
  assert.equal(result.content.length, 1)
  assert.equal(result.content[0].type, 'text')
  const payload = JSON.parse(result.content[0].text)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, code)
  return payload.error
}
