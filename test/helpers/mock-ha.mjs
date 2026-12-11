import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { assertLoopbackUrl, services, states, TEST_TOKEN } from './fixtures.mjs'

function defaultResponse({ method, path }, prefix) {
  const api = prefix + '/api'
  if (method === 'GET' && path === api + '/states') return { json: states }
  if (method === 'GET' && path.startsWith(api + '/states/')) {
    const state = states.find(item => encodeURIComponent(item.entity_id) === path.slice(api.length + 8))
    return state ? { json: state } : { status: 404 }
  }
  if (method === 'GET' && path === api + '/services') return { json: services }
  if (method === 'POST' && path.startsWith(api + '/services/')) return { json: [] }
  return { status: 404 }
}

export async function mockHa({ prefix = '', reply } = {}) {
  const requests = []
  let active = 0
  let peak = 0

  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    const { signal } = controller
    const chunks = []
    active++
    peak = Math.max(peak, active)
    res.once('close', () => {
      active--
      controller.abort()
    })
    try {
      for await (const chunk of req) chunks.push(chunk)
      const request = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(request)
      const scripted = req.headers.authorization === 'Bearer ' + TEST_TOKEN
        ? reply?.(request, signal) ?? defaultResponse(request, prefix)
        : { status: 401 }
      const { status = 200, json = {}, raw, stream, redirect, delayMs, bodyDelayMs, disconnect } = scripted
      if (delayMs) await delay(delayMs, undefined, { signal })
      if (disconnect) {
        res.destroy()
        return
      }
      if (redirect) {
        res.writeHead(302, { Location: assertLoopbackUrl(redirect).href }).end()
        return
      }
      res.writeHead(status, { 'Content-Type': 'application/json', ...scripted.headers })
      if (bodyDelayMs) {
        res.flushHeaders()
        await delay(bodyDelayMs, undefined, { signal })
      }
      if (stream) {
        const chunks = typeof stream === 'function' ? stream(signal) : stream
        for await (const chunk of chunks) {
          if (signal.aborted) return
          if (!res.write(chunk)) await once(res, 'drain', { signal })
        }
      }
      else {
        res.write(raw ?? JSON.stringify(json))
      }
      res.end()
    }
    catch {
      res.destroy()
    }
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + prefix,
    requests,
    get peak() { return peak },
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}
