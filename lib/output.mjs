export function truncationMarker(omitted) {
  return '\n… [truncated: ' + omitted + ' characters omitted]'
}

export function truncateText(text, maxChars) {
  if (text.length <= maxChars) return text
  let prefix = text.slice(0, maxChars - truncationMarker(text.length).length)
  if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1)
  return prefix + truncationMarker(text.length - prefix.length)
}
