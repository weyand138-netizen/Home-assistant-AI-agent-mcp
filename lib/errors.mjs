import { redactAttributes, redactString } from './redact.mjs'

const catalog = {
  invalid_argument: 'Arguments must match the tool schema',
  unsupported_argument: 'Per-call credentials are unsupported',
  invalid_target: 'Invalid entity target',
  missing_target: 'A target is required',
  unsupported_target: 'This target type is unsupported',
  too_many_targets: 'Too many targets',
  config_invalid: 'Home Assistant configuration is invalid',
  policy_read_only: 'Home Assistant writes are disabled',
  policy_hard_denied: 'The action is blocked by server policy',
  policy_not_allowed: 'The service is absent from the allowlist',
  policy_target_not_allowed: 'The target is absent from the allowlist for this service',
  rate_limited: 'The write rate limit was reached',
  ha_auth_failed: 'Home Assistant rejected the server credentials',
  ha_not_found: 'Home Assistant could not find the requested resource',
  ha_bad_request: 'Home Assistant rejected the request',
  ha_server_error: 'Home Assistant returned an invalid response or a server error',
  ha_unreachable: 'Home Assistant could not be reached',
  ha_timeout: 'The Home Assistant request timed out or was cancelled',
  ha_redirect_blocked: 'A Home Assistant redirect was blocked',
  response_too_large: 'The Home Assistant response exceeded the byte limit',
  internal_error: 'The tool call could not be completed',
}

export const ERROR_CODES = Object.freeze(Object.keys(catalog))

const transient = new Set(['ha_server_error', 'ha_unreachable', 'ha_timeout'])
const policyHint = 'Do not retry or look for another service to achieve the same effect. Tell the user which action was blocked and that the server configuration controls this.'
const hints = {
  config_invalid: 'Check the Home Assistant variables in the MCP server environment',
  unsupported_argument: "configure HA_URL/HA_TOKEN in the MCP client's server env",
}

export class HaMcpError extends Error {
  constructor(code, { message, details = {}, retryable, hint } = {}) {
    const safeCode = Object.hasOwn(catalog, code) ? code : 'internal_error'
    super(message ?? catalog[safeCode])
    this.code = safeCode
    this.details = details
    this.hint = hint
    this.retryable = retryable ?? transient.has(safeCode)
  }
}

export function toToolResult(error, redaction) {
  const failure = error instanceof HaMcpError ? error : new HaMcpError('internal_error')
  const { code, details } = failure
  const denied = code.startsWith('policy_') || code === 'rate_limited'
  let hint = denied ? policyHint : failure.hint ?? hints[code] ?? ''
  if (code === 'policy_read_only') {
    hint += ' To enable selected writes, set HA_POLICY_MODE=allowlist and HA_ALLOW_ACTIONS in the server environment.'
  }
  const retryable = !denied && failure.retryable
  const encode = (message, details) => JSON.stringify({
    ok: false,
    error: {
      code,
      message: redactString(message, redaction?.token),
      retryable,
      hint: redactString(hint, redaction?.token),
      details: redactAttributes(details, redaction),
    },
  })
  let text = encode(failure.message, details)
  if (Buffer.byteLength(text, 'utf8') > 2048) {
    text = encode(catalog[code], {})
  }
  return { isError: true, content: [{ type: 'text', text }] }
}
