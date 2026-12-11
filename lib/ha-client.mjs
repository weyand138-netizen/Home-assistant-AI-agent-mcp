import { isEntityId, isIdentifier } from './config.mjs'
import { HaMcpError } from './errors.mjs'
import { redactString } from './redact.mjs'

const concurrencyLimit = 4

function concurrencyGate() {
  let inFlight = 0
  const waiting = []

  return {
    acquire(signal) {
      signal.throwIfAborted()
      if (inFlight < concurrencyLimit) {
        inFlight++
        return
      }
      return new Promise((resolve, reject) => {
        const enter = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          waiting.splice(waiting.indexOf(enter), 1)
          reject(signal.reason)
        }
        waiting.push(enter)
        signal.addEventListener('abort', cancel, { once: true })
      })
    },
    release() {
      const next = waiting.shift()
      if (next) next()
      else inFlight--
    },
  }
}

async function readBody(response, limit) {
  const reader = response.body?.getReader()
  if (!reader) return ''

  const chunks = []
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) {
        await reader.cancel().catch(() => {})
        throw new HaMcpError('response_too_large')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  }
  finally {
    reader.releaseLock()
  }
}

function jsonBody(text, status, write) {
  try {
    return JSON.parse(text)
  }
  catch {
    if (status !== 400) throw new HaMcpError('ha_server_error', { retryable: !write })
    return null
  }
}

function statusError(status, write) {
  if (status === 401 || status === 403) return new HaMcpError('ha_auth_failed')
  if (status === 404) return new HaMcpError('ha_not_found')
  if (status >= 400 && status < 500) return new HaMcpError('ha_bad_request')
  return new HaMcpError('ha_server_error', { retryable: !write })
}

export function createHaClient(config, { version, log = () => {} }) {
  const { origin, basePath, host, token, timeoutMs, maxResponseBytes } = config
  const prefix = basePath + '/api/'
  const gate = concurrencyGate()

  async function request(method, path, segments, body, { signal: cancel, reqId, tool } = {}) {
    let url
    try {
      url = new URL(origin + prefix + segments.map(encodeURIComponent).join('/'))
    }
    catch {
      throw new HaMcpError('internal_error')
    }
    if (url.origin !== origin || !url.pathname.startsWith(prefix)) throw new HaMcpError('internal_error')

    const write = method === 'POST'
    const controller = new AbortController()
    const { signal } = controller
    const abort = () => controller.abort()
    const timeout = setTimeout(abort, timeoutMs)
    timeout.unref()
    if (cancel?.aborted) abort()
    else cancel?.addEventListener('abort', abort, { once: true })
    let acquired = false
    let started
    let status = null
    try {
      await gate.acquire(signal)
      acquired = true
      signal.throwIfAborted()
      const headers = { Authorization: 'Bearer ' + token, 'User-Agent': 'ha-mcp-server/' + version }
      if (write) headers['Content-Type'] = 'application/json'
      const encodedBody = write ? JSON.stringify(body) : undefined

      started = performance.now()
      const response = await fetch(url, { method, headers, body: encodedBody, signal, redirect: 'error' })
      status = response.status
      if (!response.ok && status !== 400) {
        await response.body?.cancel().catch(() => {})
        throw statusError(status, write)
      }

      const text = await readBody(response, maxResponseBytes)
      if (status === 400) {
        const message = jsonBody(text, status, write)?.message
        const details = typeof message === 'string'
          ? { upstream_message: redactString(message, token).slice(0, 300) }
          : {}
        throw new HaMcpError('ha_bad_request', { details })
      }
      return status === 204 ? null : jsonBody(text, status, write)
    }
    catch (error) {
      if (error instanceof HaMcpError) throw error
      if (signal.aborted) {
        throw new HaMcpError('ha_timeout', {
          details: write ? { outcome_unknown: true } : {},
          retryable: !write,
        })
      }
      // Node fetch exposes the redirect refusal as an Undici error cause.
      if (error?.cause?.message === 'unexpected redirect') throw new HaMcpError('ha_redirect_blocked')
      if (started === undefined) throw new HaMcpError('internal_error')
      throw new HaMcpError('ha_unreachable', { details: { host }, retryable: !write })
    }
    finally {
      clearTimeout(timeout)
      cancel?.removeEventListener('abort', abort)
      if (acquired) gate.release()
      if (started !== undefined) {
        const outcomeUnknown = write && cancel?.aborted
        log(outcomeUnknown ? 'error' : 'info', 'ha_request', {
          reqId, tool, method, path, status, duration_ms: Math.round(performance.now() - started),
          ...(outcomeUnknown ? { outcome_unknown: true } : {}),
        })
      }
    }
  }

  return {
    getServices(context) {
      return request('GET', '/api/services', ['services'], undefined, context)
    },
    getStates(entityId, context) {
      if (entityId === undefined) return request('GET', '/api/states', ['states'], undefined, context)
      if (!isEntityId(entityId)) throw new HaMcpError('invalid_argument')
      return request('GET', '/api/states/{entity_id}', ['states', entityId], undefined, context)
    },
    callService(domain, service, body, context) {
      if (!isIdentifier(domain) || !isIdentifier(service)) throw new HaMcpError('invalid_argument')
      return request('POST', '/api/services/{domain}/{service}', ['services', domain, service], body, context)
    },
  }
}
