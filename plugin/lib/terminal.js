import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const SOURCE = readFileSync(new URL('./terminal.py', import.meta.url), 'utf8')
const MAX_ACTIVE = 8
const MAX_RETIRED = 64
const MAX_OUTPUT = 128 * 1024 // UTF-16 code units, as are read cursors.
const READ_SIZE = 16 * 1024
const MAX_WRITE = 16 * 1024 // UTF-8 bytes.
const MAX_PENDING = 16
const MAX_PIPE = 256 * 1024
const MAX_FRAME = 16 * 1024 // Helper stdout, including base64.
const START_TIMEOUT = 12_000
const CONTROL_TIMEOUT = 10_000
const STOP_GRACE = 1_500
const IDLE_TIMEOUT = 120_000
const KEEPALIVE = 20_000
const MAX_LIFETIME = 4 * 60 * 60_000
const RETAIN_TIME = 120_000
const REMOTE_ERRORS = new Set([
  'TERMINAL_CWD', 'TERMINAL_EXPIRED', 'TERMINAL_IO_ERROR', 'TERMINAL_PROTOCOL_ERROR',
  'TERMINAL_START_FAILED', 'TERMINAL_START_TIMEOUT',
])

function fault(code, message) {
  return Object.assign(new Error(message), { name: 'RemoteTerminalError', code })
}

function aborted(inputPending = false) {
  return fault('TERMINAL_ABORTED', inputPending
    ? 'Terminal control was cancelled; input already sent is not undone.'
    : 'Terminal operation was cancelled.')
}

function checkSignal(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw fault('TERMINAL_SIGNAL', 'Expected an AbortSignal.')
  }
  if (signal?.aborted) throw aborted()
}

function notOpen() {
  return fault('TERMINAL_NOT_OPEN', 'Terminal is not open for input.')
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function timer(fn, ms, unref = false) {
  const handle = setTimeout(fn, ms)
  if (unref) handle.unref()
  return handle
}

function checkDimensions(cols, rows) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 500 || rows < 1 || rows > 300) {
    throw fault('TERMINAL_DIMENSIONS', 'Terminal dimensions must be integers: columns 1–500 and rows 1–300.')
  }
}

function checkCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length > 4096 || Buffer.byteLength(cwd) > 4096 ||
      !cwd.startsWith('/') || /[\u0000\uD800-\uDFFF]/u.test(cwd) ||
      (cwd !== '/' && cwd.slice(1).split('/').some(part => !part || part === '.' || part === '..'))) {
    throw fault('TERMINAL_CWD', 'A canonical absolute workspace directory is required.')
  }
}

function frame(value) {
  return `${JSON.stringify(value)}\n`
}

function splitsPair(text, index) {
  return index > 0 && index < text.length &&
    (text.charCodeAt(index) & 0xfc00) === 0xdc00 && (text.charCodeAt(index - 1) & 0xfc00) === 0xd800
}

/** Host-side terminal resource. The caller must authorize each action against its
 * owner/window and workspace; a terminal ID is a lookup key, not a credential. */
export class RemoteTerminals {
  #transport
  #active = new Map()
  #retired = new Map()
  #retireTimer
  #disposal

  constructor(transport) {
    this.#transport = transport
  }

  async open(environment, { workspaceId, cwd, cols = 80, rows = 24, signal } = {}) {
    if (this.#disposal) throw fault('TERMINAL_DISPOSED', 'Terminal service is disposed.')
    checkSignal(signal)
    if (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 256) {
      throw fault('TERMINAL_WORKSPACE', 'A workspace ID is required to start a terminal.')
    }
    checkCwd(cwd)
    checkDimensions(cols, rows)
    if (this.#active.size >= MAX_ACTIVE) throw fault('TERMINAL_LIMIT', 'The concurrent terminal limit has been reached.')
    let id
    do { id = randomUUID() } while (this.#active.has(id) || this.#retired.has(id))
    const term = {
      id, workspaceId, state: 'starting', tail: '', base: 0, nextId: 0, pending: new Map(),
      stdout: new StringDecoder('utf8'), line: Buffer.allocUnsafe(MAX_FRAME), lineLength: 0,
      controller: new AbortController(), started: deferred(), done: deferred(),
    }
    this.#active.set(id, term) // Reserves a slot before the first await.
    const onAbort = () => this.#stop(term, { state: 'error', error: aborted() })
    signal?.addEventListener('abort', onAbort, { once: true })
    term.startTimer = timer(() => this.#stop(term, {
      state: 'error', error: fault('TERMINAL_START_TIMEOUT', 'Terminal start timed out.'),
    }), START_TIMEOUT)
    void this.#launch(term, environment, frame({ op: 'start', cwd, cols, rows }))
    try {
      const error = await term.started.promise
      const earlyError = error ?? term.ending?.error ?? term.error ??
        (signal?.aborted ? aborted() : term.ending?.state === 'closed' ? notOpen() : undefined)
      if (earlyError) {
        await term.done.promise
        throw earlyError
      }
      term.exposed = true
      if (term.finished) this.#retain(term)
      return { terminalId: id }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  read(terminalId, offset, signal) {
    const term = this.#lookup(terminalId)
    checkSignal(signal)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > term.base + term.tail.length) {
      throw fault('TERMINAL_OFFSET', 'Terminal output cursor is out of range.')
    }
    const start = Math.max(offset - term.base, 0)
    if (splitsPair(term.tail, start)) throw fault('TERMINAL_OFFSET', 'Terminal cursor splits a character.')
    let end = Math.min(start + READ_SIZE, term.tail.length)
    if (splitsPair(term.tail, end)) end--
    this.#touch(term)
    const result = {
      text: term.tail.slice(start, end), next: term.base + end, truncated: offset < term.base,
      state: term.state,
    }
    if (term.exitCode !== undefined) result.exitCode = term.exitCode
    if (term.error) result.error = term.error.message
    return result
  }

  async write(terminalId, data, signal) {
    const term = this.#inputTerminal(terminalId, signal)
    if (typeof data !== 'string' || !data || data.length > MAX_WRITE || Buffer.byteLength(data) > MAX_WRITE ||
        /[\uD800-\uDFFF]/u.test(data)) {
      throw fault('TERMINAL_INPUT', 'Terminal input must be valid UTF-8 text of 1–16,384 bytes.')
    }
    await this.#control(term, { op: 'write', data }, signal)
  }

  async resize(terminalId, cols, rows, signal) {
    const term = this.#inputTerminal(terminalId, signal)
    checkDimensions(cols, rows)
    await this.#control(term, { op: 'resize', cols, rows }, signal)
  }

  async close(terminalId) {
    const term = this.#lookup(terminalId)
    if (term.done) await this.#stop(term, { state: 'closed' })
  }

  async closeWorkspace(workspaceId) {
    await Promise.all([...this.#active.values()].filter(term => term.workspaceId === workspaceId).map(term =>
      this.#stop(term, { state: 'closed' })))
  }

  async dispose() {
    this.#disposal ??= Promise.all([...this.#active.values()].map(term => this.#stop(term, { state: 'closed' })))
    clearTimeout(this.#retireTimer)
    this.#retired.clear()
    await this.#disposal
  }

  #lookup(id) {
    this.#pruneRetired()
    const term = this.#active.get(id) ?? this.#retired.get(id)
    if (!term || (term.started && !term.exposed)) throw fault('TERMINAL_NOT_FOUND', 'Terminal was not found or has expired.')
    return term
  }

  #inputTerminal(id, signal) {
    const term = this.#lookup(id)
    checkSignal(signal)
    if (term.state !== 'open' || term.ending) throw notOpen()
    return term
  }

  #touch(term) {
    if (!term.ending) term.idleTimer?.refresh()
  }

  async #launch(term, environment, startFrame) {
    try {
      const child = await this.#transport.open(environment, SOURCE, { signal: term.controller.signal })
      term.child = child
      const brokenPipe = () => {
        if (term.ending || term.pipeTimer) return
        // A pipe may close just before the helper's final exit frame arrives on stdout.
        term.pipeTimer = timer(() => this.#stop(term, {
          state: 'error', error: fault('TERMINAL_DISCONNECTED', 'The terminal transport disconnected.'),
        }), 300)
      }
      child.on('error', brokenPipe)
      child.stdin.on('error', brokenPipe)
      child.stdout.on('error', brokenPipe)
      child.stderr.on('error', brokenPipe)
      child.stdout.on('data', chunk => this.#receive(term, chunk))
      child.stderr.resume() // Drain transport diagnostics without exposing arbitrary stderr to the UI.
      child.once('close', (code, signal) => {
        const details = signal ? ` (signal ${signal})` : Number.isInteger(code) ? ` (status ${code})` : ''
        const fallback = term.lineLength
          ? fault('TERMINAL_PROTOCOL_ERROR', 'Incomplete response from the remote terminal helper.')
          : fault('TERMINAL_DISCONNECTED', `The terminal transport disconnected${details}.`)
        this.#finish(term, term.ending ?? { state: 'error', error: fallback })
      })
      if (term.finished) this.#kill(term)
      else if (term.ending) child.stdin.end()
      else child.stdin.write(startFrame)
    } catch (error) {
      if (term.child) {
        this.#stop(term, { state: 'error', error })
      } else {
        this.#finish(term, term.ending ?? { state: 'error', error })
      }
    }
  }

  #receive(term, chunk) {
    if (term.finished || term.invalidProtocol) return
    try {
      let start = 0
      while (start < chunk.length) {
        const nl = chunk.indexOf(10, start)
        const end = nl < 0 ? chunk.length : nl
        const part = chunk.subarray(start, end)
        if (term.lineLength + part.length > MAX_FRAME) throw new Error()
        if (term.lineLength || nl < 0) {
          part.copy(term.line, term.lineLength)
          term.lineLength += part.length
          if (nl >= 0) this.#receivedFrame(term, JSON.parse(term.line.toString('utf8', 0, term.lineLength)))
        } else {
          this.#receivedFrame(term, JSON.parse(part.toString('utf8')))
        }
        if (nl < 0) break
        term.lineLength = 0
        start = nl + 1
      }
    } catch {
      term.invalidProtocol = true
      this.#stop(term, {
        state: 'error', error: fault('TERMINAL_PROTOCOL_ERROR', 'Invalid response from the remote terminal helper.'),
      })
    }
  }

  #receivedFrame(term, response) {
    switch (response?.type) {
      case 'ready':
        if (term.state !== 'starting') throw new Error()
        term.state = 'open'
        if (!term.ending) {
          clearTimeout(term.startTimer)
          const expire = () => this.#stop(term, {
            state: 'error', error: fault('TERMINAL_EXPIRED', 'Terminal lease expired. Open a new terminal to continue.'),
          })
          term.idleTimer = timer(expire, IDLE_TIMEOUT, true)
          term.lifeTimer = timer(expire, MAX_LIFETIME, true)
          term.pingTimer = setInterval(() => {
            if (term.ending) return
            const stdin = term.child.stdin
            if (stdin.writable && !stdin.writableNeedDrain) stdin.write(frame({ op: 'ping' }))
          }, KEEPALIVE).unref()
          term.started.resolve()
        }
        break
      case 'data': {
        if (term.state !== 'open' || typeof response.data !== 'string') throw new Error()
        const bytes = Buffer.from(response.data, 'base64')
        if (!bytes.length || bytes.length > 8192 || bytes.toString('base64') !== response.data) throw new Error()
        this.#append(term, term.stdout.write(bytes))
        break
      }
      case 'ack': {
        if (term.state !== 'open') throw new Error()
        if (term.ending) break
        if (term.pending.keys().next().value !== response.id || !term.pending.has(response.id)) throw new Error()
        this.#settle(term, response.id)
        break
      }
      case 'exit':
        if (term.state !== 'open' || !Number.isInteger(response.code) || response.code < 0 || response.code > 255) {
          throw new Error()
        }
        this.#stop(term, { state: 'exited', exitCode: response.code })
        break
      case 'error':
        if (!REMOTE_ERRORS.has(response.code) || typeof response.message !== 'string' ||
            !response.message || response.message.length > 512) throw new Error()
        this.#stop(term, { state: 'error', error: fault(response.code, response.message) })
        break
      default:
        throw new Error()
    }
  }

  async #control(term, value, signal) {
    const stdin = term.child.stdin
    if (!stdin.writable) throw fault('TERMINAL_DISCONNECTED', 'The terminal transport disconnected.')
    const id = term.nextId + 1
    const payload = frame({ ...value, id })
    if (term.pending.size >= MAX_PENDING || stdin.writableNeedDrain ||
        stdin.writableLength + Buffer.byteLength(payload) > MAX_PIPE) {
      throw fault('TERMINAL_BUSY', 'Too much terminal input is pending; wait for it to drain.')
    }
    term.nextId = id
    const control = { ...deferred(), signal }
    control.onAbort = () => this.#stop(term, { state: 'error', error: aborted(true) })
    control.timeout = timer(() => this.#stop(term, {
      state: 'error', error: fault('TERMINAL_CONTROL_TIMEOUT', 'Terminal input timed out; it may have partially taken effect.'),
    }), CONTROL_TIMEOUT)
    term.pending.set(id, control)
    signal?.addEventListener('abort', control.onAbort, { once: true })
    this.#touch(term)
    try {
      stdin.write(payload)
    } catch {
      this.#stop(term, { state: 'error', error: fault('TERMINAL_DISCONNECTED', 'The terminal transport disconnected.') })
    }
    const error = await control.promise
    if (error) throw error
  }

  #settle(term, id, error) {
    const control = term.pending.get(id)
    term.pending.delete(id)
    clearTimeout(control.timeout)
    control.signal?.removeEventListener('abort', control.onAbort)
    control.resolve(error)
  }

  #append(term, text) {
    if (!text) return
    term.tail += text
    let drop = term.tail.length - MAX_OUTPUT
    if (drop > 0) {
      if (splitsPair(term.tail, drop)) drop++
      term.base += drop
      term.tail = term.tail.slice(drop)
    }
  }

  #stop(term, ending) {
    if (term.finished || term.ending) return term.done.promise
    term.ending = ending
    this.#quiesce(term)
    term.started.resolve(ending.error ?? notOpen())
    for (const id of term.pending.keys()) this.#settle(term, id, ending.error ?? notOpen())
    term.stopTimer = timer(() => {
      this.#kill(term)
      this.#finish(term, ending)
    }, STOP_GRACE)
    if (term.child) {
      // Preserve the remote helper's chance to kill its process group before killing SSH/WSL.
      if (term.child.stdin.writable) term.child.stdin.end(frame({ op: 'close' }))
    } else {
      term.controller.abort()
    }
    return term.done.promise
  }

  #kill(term) {
    term.controller.abort()
    const child = term.child
    if (!child) return
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
  }

  #quiesce(term) {
    clearTimeout(term.startTimer)
    clearTimeout(term.pipeTimer)
    clearTimeout(term.idleTimer)
    clearTimeout(term.lifeTimer)
    clearInterval(term.pingTimer)
  }

  #finish(term, ending) {
    if (term.finished) return
    term.finished = true
    this.#quiesce(term)
    clearTimeout(term.stopTimer)
    for (const id of term.pending.keys()) this.#settle(term, id, ending.error ?? notOpen())
    this.#append(term, term.stdout.end())
    term.state = ending.state
    term.error = ending.error
    term.exitCode = ending.exitCode
    this.#active.delete(term.id)
    if (term.exposed) this.#retain(term)
    term.started.resolve(ending.error ?? notOpen())
    term.done.resolve()
  }

  #retain(term) {
    if (this.#disposal) return
    this.#pruneRetired()
    const { id, base, tail, state, error, exitCode } = term
    this.#retired.set(id, { base, tail, state, error, exitCode, expires: performance.now() + RETAIN_TIME })
    if (this.#retired.size > MAX_RETIRED) this.#retired.delete(this.#retired.keys().next().value)
    this.#armReaper()
  }

  #pruneRetired() {
    const now = performance.now()
    for (const [id, item] of this.#retired) {
      if (item.expires > now) break
      this.#retired.delete(id)
    }
  }

  #armReaper() {
    const first = this.#retired.values().next().value
    if (this.#retireTimer || !first) return
    this.#retireTimer = timer(() => {
      this.#retireTimer = undefined
      this.#pruneRetired()
      this.#armReaper()
    }, Math.max(1, first.expires - performance.now()), true)
  }
}
