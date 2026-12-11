import { isIdentifier } from './config.mjs'
import { HaMcpError } from './errors.mjs'
import { isRecord } from './jsonrpc.mjs'
import { redactAttributes, redactString } from './redact.mjs'

const capacity = 5000
const refreshIntervalMs = 30_000
const failureBackoffMs = 30_000

function singleLine(text, token) {
  return redactString(text, token).replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ')
}

function normalizeFields(rawFields, redaction) {
  const fields = []
  for (const [name, raw] of Object.entries(rawFields ?? {})) {
    if (!isIdentifier(name) || !isRecord(raw)
      || (raw.required !== undefined && typeof raw.required !== 'boolean')
      || (raw.description !== undefined && typeof raw.description !== 'string')) continue

    const description = singleLine(raw.description ?? '', redaction.token)
    const field = { name, required: raw.required === true }
    if (['string', 'number', 'boolean'].includes(typeof raw.example)) field.example = String(raw.example)
    // Field names act like attribute keys for secrets, locations and picture URLs.
    const key = redactString(name, redaction.token)
    field.description = redactAttributes({ [name]: description }, redaction)[key]
    if (field.example !== undefined) {
      field.example = singleLine(redactAttributes({ [name]: field.example }, redaction)[key], redaction.token)
    }
    fields.push(field)
  }
  return fields
}

function normalizeService(domain, service, value, redaction) {
  if (!isIdentifier(service) || !isRecord(value)
    || (value.name !== undefined && typeof value.name !== 'string')
    || (value.description !== undefined && typeof value.description !== 'string')
    || (value.fields !== undefined && !isRecord(value.fields))
    || (value.target !== undefined && !isRecord(value.target))) return

  const entities = value.target?.entity
  if (entities !== undefined && !isRecord(entities)
    && !(Array.isArray(entities) && entities.every(isRecord))) return

  const fields = normalizeFields(value.fields, redaction)
  return {
    domain,
    service,
    description: singleLine(value.description ?? value.name ?? '', redaction.token),
    needsEntityId: isRecord(entities) || (Array.isArray(entities) && entities.length > 0)
      || fields.some(field => field.name === 'entity_id'),
    fields,
  }
}

function normalizeServices(data, redaction) {
  if (!Array.isArray(data)) throw new HaMcpError('ha_server_error')
  const entries = new Map()
  for (const group of data) {
    if (!isRecord(group) || !isIdentifier(group.domain) || !isRecord(group.services)) continue
    for (const [service, value] of Object.entries(group.services)) {
      const action = group.domain + '.' + service
      if (entries.has(action)) continue
      const entry = normalizeService(group.domain, service, value, redaction)
      if (entry) entries.set(action, entry)
      if (entries.size === capacity) return entries
    }
  }
  return entries
}

export function createServicesCache(getServices, { ttlMs, redaction, now = () => performance.now(), onError = () => {} }) {
  let entries
  let expiresAt = 0
  let forceRefreshAt = 0
  let retryAt = 0
  let errorCode
  let inFlight

  function peek() {
    return {
      entries,
      source: entries === undefined ? 'static' : !errorCode && now() < expiresAt ? 'live' : 'stale',
      errorCode,
    }
  }

  async function load(flight, context) {
    try {
      const data = await getServices({ ...context, signal: flight.controller.signal })
      entries = normalizeServices(data, redaction)
      const completedAt = now()
      expiresAt = completedAt + ttlMs
      forceRefreshAt = completedAt + refreshIntervalMs
      retryAt = 0
      errorCode = undefined
    }
    catch (error) {
      retryAt = now() + failureBackoffMs
      errorCode = error instanceof HaMcpError ? error.code : 'internal_error'
      if (!flight.controller.signal.aborted) onError(errorCode, context)
    }
    finally {
      inFlight = undefined
    }
    return peek()
  }

  async function join(flight, signal) {
    flight.waiters++
    let abort
    try {
      if (!signal) return await flight.done
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      })
      return await Promise.race([flight.done, cancelled])
    }
    finally {
      if (abort) signal.removeEventListener('abort', abort)
      if (--flight.waiters === 0 && inFlight === flight) flight.controller.abort()
    }
  }

  return {
    peek,
    async get(refresh = false, { signal, ...context } = {}) {
      signal?.throwIfAborted()
      const cached = peek()
      if (!refresh && cached.source === 'live') return cached
      if (!inFlight) {
        const time = now()
        if (time < retryAt || (refresh && time < forceRefreshAt)) return cached
        const flight = { controller: new AbortController(), waiters: 0 }
        inFlight = flight
        flight.done = load(flight, context)
        return join(flight, signal)
      }
      return join(inFlight, signal)
    },
  }
}
