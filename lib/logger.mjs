import { redactString } from './redact.mjs'

const levels = ['error', 'warn', 'info', 'debug']
const fieldsByEvent = {
  startup: ['mode', 'rule_count', 'host'],
  config_warning: ['variables'],
  tool_call: [],
  policy_decision: ['code', 'service', 'entity_ids'],
  ha_request: ['method', 'path', 'status', 'duration_ms', 'outcome_unknown'],
  error: ['code', 'variables'],
}

export function createLogger({ level, redaction }) {
  const threshold = levels.indexOf(level)
  return function log(severity, event, { reqId = null, tool = null, ...meta } = {}) {
    if (levels.indexOf(severity) > threshold || !Object.hasOwn(fieldsByEvent, event)) return

    const fields = Object.fromEntries(fieldsByEvent[event]
      .filter(key => Object.hasOwn(meta, key))
      .map(key => [key, key === 'entity_ids' ? meta[key].slice(0, 10) : meta[key]]))
    const record = {
      ts: new Date().toISOString(), level: severity, event, reqId, tool, ...fields,
    }
    process.stderr.write(JSON.stringify(record, (_key, value) => typeof value === "string" ? redactString(value, redaction?.token) : value) + '\n')
  }
}
