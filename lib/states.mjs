import { isEntityId, isIdentifier } from './config.mjs'
import { HaMcpError } from './errors.mjs'
import { truncateText, truncationMarker } from './output.mjs'
import { redactAttributes, redactString } from './redact.mjs'

const defaultLimit = 50
const maxLimit = 200
const maxSearch = 64
const maxAttributes = 20

export const stateProperties = {
  entity_id: {
    type: 'string',
    description: '查询单个实体，例如 light.test_lamp',
  },
  domain: { type: 'string', description: '按实体所属域筛选列表' },
  search: {
    type: 'string', maxLength: maxSearch,
    description: '在实体 ID 和名称中搜索，不区分大小写',
  },
  limit: { type: 'integer', minimum: 1, maximum: maxLimit, default: defaultLimit },
  offset: { type: 'integer', minimum: 0, default: 0 },
  attributes: { type: 'array', items: { type: 'string' }, maxItems: maxAttributes },
}

export function stateOptions({ entity_id: entityId, domain, search, limit = defaultLimit, offset = 0, attributes }) {
  if ((entityId !== undefined && !isEntityId(entityId))
    || (domain !== undefined && !isIdentifier(domain))
    || (search !== undefined && [...search].length > maxSearch)
    || !Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit
    || !Number.isSafeInteger(offset) || offset < 0
    || (attributes !== undefined && (attributes.length > maxAttributes || attributes.some(key => typeof key !== 'string')))) {
    throw new HaMcpError('invalid_argument')
  }
  return { entityId, domain, search: search?.toLowerCase(), limit, offset, attributes }
}

function singleLine(text, token) {
  return redactString(text, token).replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ')
}

function stateSummary(state, token) {
  if (!state || typeof state.entity_id !== 'string' || typeof state.state !== 'string') {
    throw new HaMcpError('ha_server_error')
  }
  const name = state.attributes?.friendly_name
  const id = singleLine(state.entity_id, token)
  return {
    entityId: state.entity_id,
    id,
    name: typeof name === 'string' && name ? singleLine(name, token) : id,
    value: singleLine(state.state, token),
    attributes: state.attributes,
  }
}

function summaryLine({ name, id, value }) {
  return '• ' + name + ' (' + id + '): ' + value
}

function formatAttributes(attributes, keys, redaction) {
  const entries = attributes && typeof attributes === 'object' && !Array.isArray(attributes)
    ? Object.entries(attributes)
    : []
  const selected = Object.fromEntries(keys === undefined ? entries : entries.filter(([key]) => keys.includes(key)))
  const safe = redactAttributes(selected, redaction)
  const ordered = Object.fromEntries(Object.keys(safe).sort().map(key => [key, safe[key]]))
  return JSON.stringify(ordered).replace(/[\u0085\u2028\u2029]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

function pageText(matches, options, redaction, maxChars) {
  const { offset, limit, domain, search, attributes } = options
  const legacy = offset === 0 && domain === undefined && search === undefined
    && attributes === undefined && matches.length <= limit
  if (!legacy) matches.sort((a, b) => a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0)

  const rows = matches.slice(offset, offset + limit).map(state =>
    summaryLine(state) + (attributes === undefined ? '' : ' attributes: ' + formatAttributes(state.attributes, attributes, redaction)))
  const header = count => {
    const end = offset + count
    const range = count ? (offset + 1) + '–' + end : '0'
    return '共匹配 ' + matches.length + ' 个实体，显示 ' + range + '，next offset: '
      + (end < matches.length ? end : 'none') + '。'
  }
  const body = rows.length ? '\n' + rows.join('\n') : ''
  const complete = (legacy ? '当前共 ' + matches.length + ' 个实体：' + (rows.length ? '' : '\n') : header(rows.length)) + body
  if (complete.length <= maxChars) return complete

  // Advance the cursor only past rows included in this output.
  let shown = 0
  let used = 0
  for (const row of rows) {
    const next = used + row.length + 1
    if (header(shown + 1).length + next + truncationMarker(body.length - next).length > maxChars) break
    shown++
    used = next
  }
  if (shown) return header(shown) + body.slice(0, used) + truncationMarker(body.length - used)
  return header(1) + truncateText(body, maxChars - header(1).length)
}

export function formatStates(data, options, redaction, maxChars) {
  if (options.entityId !== undefined) {
    const state = stateSummary(data, redaction.token)
    const changed = typeof data.last_changed === 'string' ? singleLine(data.last_changed, redaction.token) : 'null'
    return truncateText(summaryLine(state) + '\nlast_changed: ' + changed
      + '\nattributes: ' + formatAttributes(state.attributes, options.attributes, redaction), maxChars)
  }

  if (!Array.isArray(data)) throw new HaMcpError('ha_server_error')
  const { domain, search } = options
  const matches = data.map(state => stateSummary(state, redaction.token)).filter(state =>
    (domain === undefined || state.entityId.startsWith(domain + '.'))
    && (search === undefined || state.id.toLowerCase().includes(search) || state.name.toLowerCase().includes(search)))
  return pageText(matches, options, redaction, maxChars)
}
