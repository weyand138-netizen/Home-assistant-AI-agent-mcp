import { isIP } from 'node:net'
import { validateActionRule } from './policy.mjs'

const identifier = /^[a-z][a-z0-9_]{0,63}$/
const entityIdentifier = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/

export function isIdentifier(value) {
  return typeof value === 'string' && identifier.test(value)
}

export function isEntityId(value) {
  return typeof value === 'string' && value.length <= 128 && entityIdentifier.test(value)
}

const servicesTtlVariable = 'HA_SERVICES_CACHE_TTL_MS'

export const CONFIG_VARIABLES = Object.freeze([
  'HA_URL', 'HA_TOKEN', 'HA_ALLOW_INSECURE_HTTP', 'HA_TIMEOUT_MS', 'HA_POLICY_MODE',
  'HA_ALLOW_ACTIONS', 'HA_DRY_RUN', 'HA_MAX_TARGETS', 'HA_MAX_CALLS_PER_MINUTE',
  'HA_MAX_OUTPUT_CHARS', 'HA_MAX_RESPONSE_BYTES', 'HA_LOG_LEVEL', 'HA_REDACT_LOCATION', servicesTtlVariable,
])

const known = new Set(CONFIG_VARIABLES)

const policyVariables = new Set([
  'HA_POLICY_MODE', 'HA_ALLOW_ACTIONS', 'HA_DRY_RUN', 'HA_MAX_TARGETS', 'HA_MAX_CALLS_PER_MINUTE',
])

function allowsPrivateHttp(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  switch (isIP(host)) {
    case 4: {
      const [first, second] = host.split('.').map(Number)
      return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
        || (first === 192 && second === 168) || (first === 169 && second === 254)
    }
    case 6:
      return host === '::1' || /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)
    default:
      return !host.includes('.') || /\.(?:local|lan|home\.arpa)$/.test(host)
  }
}

function parseOrigin(value, allowHttp) {
  if (!/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/i.test(value)
    || /[\x00-\x20\x7f]/.test(value)) {
    return { reason: 'Expected an HTTP(S) URL without userinfo, query or fragment' }
  }

  let url
  try {
    url = new URL(value)
  }
  catch {
    return { reason: 'Expected a valid HTTP(S) URL with a port from 1 to 65535' }
  }

  if (url.port === '0') return { reason: 'Port must be from 1 to 65535' }
  if (url.protocol === 'http:' && !allowHttp && !allowsPrivateHttp(url.hostname)) {
    return { reason: 'Use HTTPS or explicitly set HA_ALLOW_INSECURE_HTTP for this host' }
  }

  return { origin: url.origin, host: url.hostname, basePath: url.pathname.replace(/\/+$/, '') }
}

function parseActions(value) {
  if (value.trim() === '') return { entries: [] }
  const entries = value.split(',').map(entry => entry.trim())
  const syntaxError = { reason: 'Expected up to 200 valid service rules, each up to 120 characters' }
  if (entries.length > 200) return syntaxError

  for (const entry of entries) {
    if (entry.length > 120) return syntaxError
    const [action, target, extra] = entry.split(':')
    const [domain, service, suffix] = action.split('.')
    if (extra !== undefined || suffix !== undefined || !isIdentifier(domain) || !isIdentifier(service)) return syntaxError
    if (target !== undefined && target !== domain + '.*' && !isEntityId(target)) return syntaxError
    const reason = validateActionRule(action, target)
    if (reason) return { reason }
  }
  return { entries: [...new Set(entries)] }
}

export function loadConfig(env) {
  const issues = []
  const issue = (variable, reason) => issues.push(Object.freeze({ variable, reason }))

  function boolean(variable, fallback) {
    const value = env[variable]?.toLowerCase()
    if (value === undefined) return fallback
    if (value === 'true' || value === '1') return true
    if (value === 'false' || value === '0') return false
    issue(variable, 'Expected true, false, 1 or 0')
    return fallback
  }

  function integer(variable, fallback, min, max) {
    const raw = env[variable]
    if (raw === undefined) return fallback
    const value = Number(raw)
    if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= min && value <= max) return value
    issue(variable, 'Expected an integer from ' + min + ' to ' + max)
    return fallback
  }

  const allowInsecureHttp = boolean('HA_ALLOW_INSECURE_HTTP', false)
  let endpoint
  if (!env.HA_URL) {
    issue('HA_URL', 'Required for Home Assistant tools')
  }
  else {
    endpoint = parseOrigin(env.HA_URL, allowInsecureHttp)
    if (endpoint.reason) issue('HA_URL', endpoint.reason)
  }

  const token = env.HA_TOKEN?.trim() ?? ''
  if (!token) issue('HA_TOKEN', 'Required for Home Assistant tools')
  else if (/^Bearer\s/i.test(token)) issue('HA_TOKEN', 'Provide the token without the Bearer prefix')
  else if (!/^[\x21-\x7e]{1,4096}$/.test(token)) {
    issue('HA_TOKEN', 'Expected up to 4096 printable ASCII characters without whitespace')
  }

  const mode = env.HA_POLICY_MODE ?? 'read-only'
  let policyMode = mode === 'strict' ? 'allowlist' : mode
  if (policyMode !== 'read-only' && policyMode !== 'allowlist') {
    issue('HA_POLICY_MODE', mode === 'safe' ? 'The safe mode is not available in this version' : 'Expected read-only or allowlist')
    policyMode = 'read-only'
  }

  const actions = parseActions(env.HA_ALLOW_ACTIONS ?? '')
  if (actions.reason) issue('HA_ALLOW_ACTIONS', actions.reason)

  let logLevel = env.HA_LOG_LEVEL ?? 'info'
  if (!['error', 'warn', 'info', 'debug'].includes(logLevel)) {
    issue('HA_LOG_LEVEL', 'Expected error, warn, info or debug')
    logLevel = 'info'
  }

  const writePolicy = Object.freeze({
    policyMode,
    allowActions: Object.freeze(actions.entries ?? []),
    dryRun: boolean('HA_DRY_RUN', false),
    maxTargets: integer('HA_MAX_TARGETS', 5, 1, 25),
    maxCallsPerMinute: integer('HA_MAX_CALLS_PER_MINUTE', 30, 1, 600),
  })

  const servicesCacheTtlMs = integer(servicesTtlVariable, 600_000, 10_000, 86_400_000)
  const invalidServicesTtl = issues.some(issue => issue.variable === servicesTtlVariable)

  const config = Object.freeze({
    origin: endpoint?.origin,
    host: endpoint?.host,
    basePath: endpoint?.basePath,
    token,
    allowInsecureHttp,
    timeoutMs: integer('HA_TIMEOUT_MS', 30_000, 1000, 120_000),
    ...writePolicy,
    maxOutputChars: integer('HA_MAX_OUTPUT_CHARS', 20_000, 1000, 100_000),
    maxResponseBytes: integer('HA_MAX_RESPONSE_BYTES', 8_388_608, 65_536, 33_554_432),
    servicesCacheTtlMs: invalidServicesTtl ? null : servicesCacheTtlMs,
    logLevel,
    redactLocation: boolean('HA_REDACT_LOCATION', true),
  })

  const unknown = Object.keys(env).filter(name => name.startsWith('HA_') && !known.has(name))
  return Object.freeze({
    // Discovery settings cannot disable service writes or state reads.
    config: issues.some(issue => issue.variable !== servicesTtlVariable) ? null : config,
    issues: Object.freeze(issues),
    writePolicy,
    policyIssues: Object.freeze(issues.filter(({ variable }) => policyVariables.has(variable))),
    unknown: Object.freeze(unknown),
    logLevel,
    redactLocation: config.redactLocation,
    maxOutputChars: config.maxOutputChars,
    redactionToken: token,
  })
}
