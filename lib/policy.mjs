import { HaMcpError } from './errors.mjs'

const HARD_DENY = {
  services: new Set([
    'homeassistant.stop', 'homeassistant.restart', 'homeassistant.reload_all',
    'homeassistant.reload_core_config', 'homeassistant.reload_config_entry',
    'homeassistant.reload_custom_templates', 'homeassistant.set_location',
    'camera.snapshot', 'camera.record', 'camera.play_stream',
    'scene.apply', 'scene.create', 'scene.delete', 'input_select.set_options',
  ]),
  domains: new Set([
    'recorder', 'backup', 'cloud', 'system_log', 'logger', 'conversation', 'hassio',
    'shell_command', 'python_script', 'pyscript', 'rest_command', 'mqtt',
  ]),
}

const HIGH_RISK = new Set([
  'lock', 'alarm_control_panel', 'cover', 'valve', 'siren', 'script', 'automation', 'scene', 'camera',
])

function domainOf(qualifiedName) {
  return qualifiedName.slice(0, qualifiedName.indexOf('.'))
}

export function isHardDenied(action) {
  return HARD_DENY.services.has(action) || HARD_DENY.domains.has(domainOf(action))
}

export function validateActionRule(action, target) {
  if (isHardDenied(action)) return 'Contains a service that is always denied'
  if (HIGH_RISK.has(domainOf(action)) && (target === undefined || target.endsWith('.*'))) {
    return 'A high-risk service requires an exact entity rule'
  }
}

export function checkWriteMode(mode, action) {
  const details = { service: action }
  if (mode === 'read-only') throw new HaMcpError('policy_read_only', { details })
  if (isHardDenied(action)) throw new HaMcpError('policy_hard_denied', { details })
}

export function createPolicy(entries) {
  const rules = new Map()
  for (const entry of entries) {
    const [action, target] = entry.split(':')
    if (!rules.has(action)) rules.set(action, new Set())
    rules.get(action).add(target)
  }

  return function evaluate(action, { present, ids }) {
    const targets = rules.get(action)
    const details = { service: action }
    if (!targets) throw new HaMcpError('policy_not_allowed', { details })

    if (!present && targets.has(undefined)) return
    const hasTargetRule = !targets.has(undefined) || targets.size > 1
    if (ids.length === 0 && hasTargetRule) throw new HaMcpError('missing_target', { details })

    const domain = domainOf(action)
    const wildcard = !HIGH_RISK.has(domain) && targets.has(domain + '.*')
    const denied = ids.filter(id => {
      if (targets.has(id)) return false
      const entityDomain = domainOf(id)
      return !wildcard || entityDomain !== domain || HIGH_RISK.has(entityDomain)
    })
    if (!hasTargetRule || denied.length) {
      throw new HaMcpError('policy_target_not_allowed', {
        details: { ...details, entity_ids: denied.slice(0, 10) },
      })
    }
  }
}
