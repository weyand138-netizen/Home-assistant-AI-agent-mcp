const hidden = '[REDACTED]'
const secretKey = /token|secret|password|passwd|api[_-]?key|authorization|credential/i
const locationKey = /^(latitude|longitude|gps_accuracy)$/i

export function redactString(value, token = '') {
  const withoutBearer = value.replace(/Bearer\s+\S+/gi, hidden)
  return token ? withoutBearer.replaceAll(token, hidden) : withoutBearer
}

export function redactAttributes(value, { token = '', redactLocation = true } = {}) {
  function redact(item) {
    if (typeof item === 'string') return redactString(item, token)
    if (Array.isArray(item)) return item.map(redact)
    if (item === null || typeof item !== 'object') return item

    return Object.fromEntries(Object.entries(item).map(([key, entry]) => {
      const safeKey = redactString(key, token)
      if (secretKey.test(key) || (redactLocation && locationKey.test(key))) return [safeKey, hidden]
      if (key.toLowerCase() === 'entity_picture' && typeof entry === 'string') {
        return [safeKey, redactString(entry.split(/[?#]/, 1)[0], token)]
      }
      return [safeKey, redact(entry)]
    }))
  }
  return redact(value)
}
