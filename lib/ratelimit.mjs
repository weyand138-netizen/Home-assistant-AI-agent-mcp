const windowMs = 60_000

export function createWriteLimiter(maxCalls, now = () => performance.now()) {
  const attempts = []

  return {
    retryAfter() {
      const time = now()
      while (attempts.length && attempts[0] <= time - windowMs) attempts.shift()
      return attempts.length < maxCalls ? 0 : Math.ceil((attempts[0] + windowMs - time) / 1000)
    },
    record() {
      attempts.push(now())
    },
  }
}
