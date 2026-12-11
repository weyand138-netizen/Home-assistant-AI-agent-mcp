import { isEntityId } from './config.mjs'
import { HaMcpError } from './errors.mjs'

const maxBodyBytes = 16_384
const maxBodyDepth = 6
const broadTargets = new Set(['device_id', 'area_id', 'floor_id', 'label_id', 'target'])

function checkSize(text) {
  if (Buffer.byteLength(text, 'utf8') > maxBodyBytes) {
    throw new HaMcpError('invalid_argument', { message: 'The service body exceeds 16 KiB' })
  }
}

function exceedsDepth(value, depth = 1) {
  if (value === null || typeof value !== 'object') return false
  return depth > maxBodyDepth || Object.values(value).some(item => exceedsDepth(item, depth + 1))
}

export function parseServiceBody(input) {
  if (input === undefined) return {}
  let body = input
  if (typeof input === 'string') {
    checkSize(input)
    try {
      body = JSON.parse(input)
    }
    catch {
      throw new HaMcpError('invalid_argument', { message: 'The legacy service body must contain valid JSON' })
    }
  }

  if (!body || Object.getPrototypeOf(body) !== Object.prototype) {
    throw new HaMcpError('invalid_argument', { message: 'The service body must be a plain object' })
  }
  if (exceedsDepth(body)) {
    throw new HaMcpError('invalid_argument', { message: 'The service body exceeds six levels of nesting' })
  }
  checkSize(JSON.stringify(body))
  return body
}

function hasUnsupportedTarget(value, root = true) {
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) =>
    broadTargets.has(key) || (!root && key === 'entity_id') || hasUnsupportedTarget(child, false))
}

export function extractTargets(body, maxTargets) {
  // The supported REST target is a top-level entity_id. Never infer entities from other selectors.
  if (hasUnsupportedTarget(body)) throw new HaMcpError('unsupported_target')
  if (!Object.hasOwn(body, 'entity_id')) return { present: false, ids: [] }

  const target = body.entity_id
  const candidates = typeof target === 'string' ? (target.trim() ? target.split(',') : []) : target
  if (!Array.isArray(candidates)) throw new HaMcpError('invalid_target')

  const ids = new Set()
  for (const candidate of candidates) {
    const id = typeof candidate === 'string' ? candidate.trim() : null
    if (!isEntityId(id)) throw new HaMcpError('invalid_target')
    ids.add(id)
  }
  if (ids.size > maxTargets) throw new HaMcpError('too_many_targets', { details: { max_targets: maxTargets } })
  return { present: true, ids: [...ids] }
}

export function withCheckedTargets(body, ids) {
  if (ids.length === 0) return body
  const normalized = { ...body, entity_id: ids.length === 1 ? ids[0] : ids }
  checkSize(JSON.stringify(normalized))
  return normalized
}
