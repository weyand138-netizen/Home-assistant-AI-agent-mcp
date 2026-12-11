const maxLineBytes = 1024 * 1024
const shutdownDeadlineMs = 900

export class JsonRpcError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRequestId(value) {
  return typeof value === 'string' || Number.isSafeInteger(value)
}

function flush(stream) {
  if (stream.destroyed || stream.writableLength === 0) return
  return new Promise(resolve => stream.write('', resolve))
}

export function startJsonRpc({ dispatch, log, isSafeId }) {
  const pending = new Map()
  const line = Buffer.allocUnsafe(maxLineBytes)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let length = 0
  let discarding = false
  let stopping = false
  let fatalLogged = false

  function write(message) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  function writeError(id, code, message) {
    write({ id, error: { code, message } })
  }

  async function respond({ method, id, params }, { signal }) {
    try {
      const result = await dispatch(method, params, { reqId: id, signal })
      if (!signal.aborted) write({ id, result })
    }
    catch (error) {
      if (signal.aborted) return
      if (error instanceof JsonRpcError) writeError(id, error.code, error.message)
      else {
        log('error', 'error', { reqId: id, code: 'internal_error' })
        writeError(id, -32603, 'Internal error')
      }
    }
  }

  function handleLine(bytes) {
    let request
    try {
      request = JSON.parse(decoder.decode(bytes))
    }
    catch {
      writeError(null, -32700, 'Parse error')
      return
    }

    const hasId = isRecord(request) && Object.hasOwn(request, 'id')
    const id = hasId && isRequestId(request.id) && isSafeId(request.id) ? request.id : null
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string'
      || Object.hasOwn(request, 'result') || Object.hasOwn(request, 'error') || (hasId && id === null)) {
      writeError(id, -32600, 'Invalid Request')
      return
    }

    if (!hasId) {
      if (request.method === 'notifications/cancelled' && isRecord(request.params)) {
        const { requestId } = request.params
        const active = pending.get(requestId)
        if (active?.method === 'tools/call') active.controller.abort()
      }
      return
    }

    if (pending.has(id)) {
      writeError(null, -32600, 'Request ID is already in flight')
      return
    }
    const active = { method: request.method, controller: new AbortController() }
    pending.set(id, active)
    active.done = respond(request, active.controller).finally(() => pending.delete(id))
  }

  function readChunk(chunk) {
    for (let offset = 0; offset < chunk.length && !stopping;) {
      const newline = chunk.indexOf(10, offset)
      const end = newline === -1 ? chunk.length : newline
      if (!discarding) {
        const bytes = end - offset
        if (length + bytes > line.length) {
          length = 0
          discarding = true
          writeError(null, -32600, 'Input line exceeds 1 MiB')
        }
        else {
          chunk.copy(line, length, offset, end)
          length += bytes
        }
      }
      if (newline === -1) return
      if (!discarding) handleLine(line.subarray(0, length))
      length = 0
      discarding = false
      offset = end + 1
    }
  }

  function shutdown(code) {
    if (code || !stopping) process.exitCode = code
    if (stopping) return
    stopping = true
    process.stdin.pause()
    const deadline = setTimeout(() => process.exit(process.exitCode), shutdownDeadlineMs)
    const active = [...pending.values()]
    for (const { controller } of active) controller.abort()
    void Promise.allSettled(active.map(request => request.done))
      .then(() => Promise.all([flush(process.stdout), flush(process.stderr)]))
      .then(() => {
        clearTimeout(deadline)
        process.exit(process.exitCode)
      }, () => process.exit(1))
  }

  function fatal(code) {
    if (!fatalLogged) {
      fatalLogged = true
      log('error', 'error', { code })
    }
    shutdown(1)
  }

  process.stdin.on('data', readChunk)
  process.stdin.once('end', () => shutdown(0))
  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))
  process.on('uncaughtException', () => fatal('uncaught_exception'))
  process.on('unhandledRejection', () => fatal('unhandled_rejection'))
}
