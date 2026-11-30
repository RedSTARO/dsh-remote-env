import { readFileSync } from 'node:fs'
import { TextDecoder } from 'node:util'
import { canonicalPath } from './coordinates.js'

const SOURCE = readFileSync(new URL('./files.py', import.meta.url), 'utf8')
// Match the wire limits in the helper. Nothing from a request is put in the source or command line.
const MAX_INPUT = 4 * 1024 * 1024
const MAX_OUTPUT = 2 * 1024 * 1024
const MAX_FILE = 2 * 1024 * 1024
const MAX_READ_PAGE = 128 * 1024
export { MAX_FILE as REMOTE_TEXT_BYTES, MAX_READ_PAGE as REMOTE_TEXT_PAGE_BYTES }
const MAX_RESULTS = 200
const MAX_SKILL_FILES = 48
const MAX_SKILL_HEAD = 16 * 1024
const MAX_PATCH_FILES = 32
const MAX_DIAGNOSTIC = 8192
const DEADLINE_MS = 30_000

function failure(code, message, fields) {
  return Object.assign(new Error(message), { code }, fields)
}

function cancellation(signal) {
  if (signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'REMOTE_TIMEOUT') {
    return failure('REMOTE_TIMEOUT', 'The remote file operation timed out.')
  }
  const error = failure('ABORT_ERR', 'The remote file operation was cancelled.')
  error.name = 'AbortError'
  return error
}

function abnormalExit(exitCode, exitSignal, stderr) {
  // Transport exit statuses are not file errors. SSH and WSL sometimes write diagnostics
  // in different encodings; the NUL stripping also handles an ASCII subset of UTF-16LE.
  const diagnostic = stderr.toString('utf8').replaceAll('\0', '')
  let [code, message] = ['REMOTE_HELPER_FAILED', 'The remote Python file helper exited before returning a result.']
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|Offending .* key/i.test(diagnostic)) {
    [code, message] = ['REMOTE_HOST_KEY_CHANGED', 'SSH host key verification failed. Check the saved host fingerprint.']
  } else if (exitCode === 255 && /permission denied|authentication fail|no supported authentication/i.test(diagnostic)) {
    [code, message] = ['REMOTE_AUTH_FAILED', 'SSH authentication failed. Check the configured user and key or agent.']
  } else if (/connection .*timed out|operation timed out/i.test(diagnostic)) {
    [code, message] = ['REMOTE_TIMEOUT', 'The connection to the remote environment timed out.']
  } else if (/python3.*(?:command not found|not found|no such file)/i.test(diagnostic)) {
    [code, message] = ['REMOTE_PYTHON_UNAVAILABLE', 'Python 3 is not available in the remote environment.']
  } else if (exitCode === 255 || exitSignal || /Wsl\/|connection (?:closed|reset|refused)|could not resolve hostname|broken pipe/i.test(diagnostic)) {
    [code, message] = ['REMOTE_CONNECTION_FAILED', 'The remote connection failed before a file result was received.']
  }
  // Do not expose raw SSH diagnostics (which can contain local credential paths).
  return failure(code, message, { details: { exitCode, signal: exitSignal } })
}

// The helper source is shipped with this decoder, so validate its fixed wire shapes.
// Check array sizes before inspecting elements; do not walk arbitrary JSON subtrees.
function hasFields(value, required, optional = []) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function arrayOf(value, max, valid) {
  return Array.isArray(value) && value.length <= max && value.every(valid)
}

function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function boundedText(value, maxBytes) {
  return typeof value === 'string' && value.length <= maxBytes && value.isWellFormed()
    && !value.includes('\0') && Buffer.byteLength(value) <= maxBytes
}

const validPath = value => typeof value === 'string' && value.length <= 4096 && value.isWellFormed() && canonicalPath(value)
const validVersion = value => typeof value === 'string' && value.length === 67 && /^v1:[0-9a-f]{64}$/.test(value)
const optionalLineTruncation = value => value === undefined || value === true

function validRead(result, preview) {
  const fields = ['path', 'version', 'text', 'startLine', 'endLine', 'totalLines', 'truncated']
  if (preview) fields.push('size')
  if (!hasFields(result, fields, ['lineTruncated']) || !validPath(result.path)
    || !validVersion(result.version) || !boundedText(result.text, MAX_READ_PAGE)
    || !integer(result.startLine, 1) || !integer(result.endLine, 0) || !integer(result.totalLines, 0, MAX_FILE)
    || !optionalLineTruncation(result.lineTruncated) || (preview && !integer(result.size, 0, MAX_FILE))) return false
  const { text, startLine, endLine, totalLines, truncated, lineTruncated } = result
  const count = endLine - startLine + 1
  // An empty page has endLine = startLine - 1, including offsets far past EOF.
  return (count === 0 ? text === '' && startLine > totalLines
    : count > 0 && count <= (preview ? 5000 : 2000) && text !== '' && endLine <= totalLines)
    && (!lineTruncated || count === 1) && truncated === (endLine < totalLines || lineTruncated === true)
}

function patchChange(change) {
  switch (change?.action) {
    case 'delete':
      return hasFields(change, ['path', 'action']) && validPath(change.path)
    case 'add':
    case 'update':
      return hasFields(change, ['path', 'action', 'version']) && validPath(change.path) && validVersion(change.version)
    case 'move':
      return hasFields(change, ['path', 'action', 'from', 'version']) && validPath(change.path)
        && validPath(change.from) && validVersion(change.version)
    default:
      return false
  }
}

const RESULTS = {
  browse(result) {
    if (!hasFields(result, ['path', 'directories', 'truncated']) || !validPath(result.path)
      || typeof result.truncated !== 'boolean') return false
    const prefix = result.path === '/' ? '/' : `${result.path}/`
    return arrayOf(result.directories, MAX_RESULTS, entry => hasFields(entry, ['name', 'path'])
      && typeof entry.name === 'string' && entry.name.length > 0 && !entry.name.includes('/')
      && validPath(entry.path) && entry.path === prefix + entry.name)
  },
  stat(result) {
    return hasFields(result, ['path', 'kind', 'version', 'size']) && validPath(result.path)
      && (result.kind === 'file' || result.kind === 'directory') && validVersion(result.version)
      // st_size is an informational POSIX offset; very large sparse files can exceed JS's safe integer range.
      && Number.isInteger(result.size) && result.size >= 0 && result.size <= 2 ** 63
  },
  read: result => validRead(result, false),
  preview: result => validRead(result, true),
  write(result) {
    return hasFields(result, ['path', 'version']) && validPath(result.path) && validVersion(result.version)
  },
  edit(result) {
    return hasFields(result, ['path', 'version', 'replacements']) && validPath(result.path)
      && validVersion(result.version) && integer(result.replacements, 1, MAX_FILE)
  },
  apply_patch(result) {
    return hasFields(result, ['changes']) && arrayOf(result.changes, MAX_PATCH_FILES, patchChange)
      && result.changes.length > 0
  },
  glob(result) {
    return hasFields(result, ['paths', 'truncated', 'engine']) && result.engine === 'python'
      && typeof result.truncated === 'boolean' && arrayOf(result.paths, MAX_RESULTS, validPath)
  },
  grep(result) {
    return hasFields(result, ['matches', 'truncated', 'engine']) && (result.engine === 'rg' || result.engine === 'python')
      && typeof result.truncated === 'boolean' && arrayOf(result.matches, MAX_RESULTS, match => (
        hasFields(match, ['path', 'line', 'text'], ['lineTruncated']) && validPath(match.path)
        && integer(match.line, 1, MAX_FILE) && boundedText(match.text, 2048)
        && optionalLineTruncation(match.lineTruncated) && (!match.lineTruncated || result.truncated)
      ))
  },
  skillscan(result) {
    return hasFields(result, ['skills', 'complete']) && typeof result.complete === 'boolean'
      && arrayOf(result.skills, MAX_SKILL_FILES, entry => hasFields(entry, ['path', 'source', 'rank', 'head'])
        && validPath(entry.path) && typeof entry.source === 'string' && entry.source.length > 0
        && Buffer.byteLength(entry.source) <= 64 && integer(entry.rank, 0, 1_000_000)
        && boundedText(entry.head, MAX_SKILL_HEAD))
  },
}

function validError(operation, error) {
  if (!hasFields(error, ['code', 'message'], ['path', 'errno', 'details'])
    || typeof error.code !== 'string' || !(error.code === 'REMOTE_TIMEOUT' || /^FS_[A-Z0-9_]+$/.test(error.code))
    || typeof error.message !== 'string' || (error.path !== undefined && !validPath(error.path))
    || (error.errno !== undefined && (typeof error.errno !== 'string' || !/^E[A-Z0-9_]+$/.test(error.errno)))) return false
  const { details } = error
  return details === undefined || (operation === 'apply_patch' && hasFields(details, ['applied', 'failedPath'])
    && validPath(details.failedPath) && arrayOf(details.applied, MAX_PATCH_FILES, patchChange))
}

function decodeResponse(operation, chunks, size) {
  let reply
  try {
    reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  } catch {
    throw failure('REMOTE_PROTOCOL_ERROR', 'The remote helper did not return a valid UTF-8 JSON result.')
  }
  if (reply?.ok === true && hasFields(reply, ['ok', 'result']) && RESULTS[operation](reply.result)) return reply.result
  if (reply?.ok === false && hasFields(reply, ['ok', 'error']) && validError(operation, reply.error)) {
    const { code, message, path, errno, details } = reply.error
    throw failure(code, message, {
      ...(path !== undefined && { path }),
      ...(errno !== undefined && { errno }),
      ...(details !== undefined && { details }),
    })
  }
  throw failure('REMOTE_PROTOCOL_ERROR', 'The remote helper returned an unexpected response.')
}

function stop(child) {
  // A transport can report an error during forced shutdown; do not let it go unhandled.
  child.on('error', () => {})
  child.stdin?.on('error', () => {})
  child.stdin?.destroy()
  if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
}

function exchange(child, operation, request, signal) {
  return new Promise((resolve, reject) => {
    if (!child.stdin || !child.stdout || !child.stderr) {
      stop(child)
      reject(failure('REMOTE_PROTOCOL_ERROR', 'The transport did not open all three helper pipes.'))
      return
    }
    const chunks = []
    let size = 0
    let stderr = Buffer.alloc(0)
    let done = false
    const finish = (error, result) => {
      if (done) return
      done = true
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(result)
    }
    const onAbort = () => {
      finish(signal.reason)
      stop(child)
    }
    const onError = () => finish(signal.aborted ? signal.reason
      : failure('REMOTE_CONNECTION_FAILED', 'The remote helper process or its output pipes failed.'))
    child.on('error', onError)
    child.stdout.on('error', onError)
    child.stderr.on('error', onError)
    // EPIPE commonly precedes an SSH authentication error; classify using the exit and stderr.
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_OUTPUT) {
        finish(failure('REMOTE_OUTPUT_LIMIT', 'The remote helper response exceeded its size limit.'))
        stop(child)
      } else {
        chunks.push(chunk)
      }
    })
    child.stderr.on('data', (chunk) => {
      if (done) return
      const tail = chunk.subarray(Math.max(0, chunk.length - MAX_DIAGNOSTIC))
      stderr = Buffer.concat([stderr.subarray(Math.max(0, stderr.length + tail.length - MAX_DIAGNOSTIC)), tail])
    })
    child.once('close', (code, remainingSignal) => {
      if (done) return
      if (signal.aborted) return finish(signal.reason)
      if (code !== 0) return finish(abnormalExit(code, remainingSignal, stderr))
      try {
        finish(null, decodeResponse(operation, chunks, size))
      } catch (error) {
        finish(error)
      }
    })
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    else child.stdin.end(request)
  })
}

export class RemoteFiles {
  constructor(transport) {
    this.transport = transport
  }

  async run(environment, operation, args = {}, { root, cwd, signal, beforeSend } = {}) {
    if (signal?.aborted) throw cancellation(signal)
    if (typeof operation !== 'string' || !Object.hasOwn(RESULTS, operation)) {
      throw failure('FS_INVALID_ARGUMENT', 'Unknown remote file operation.')
    }
    if (root == null && operation !== 'browse' && operation !== 'stat') {
      throw failure('FS_WORKSPACE_REQUIRED', 'A remote workspace root is required for this file operation.')
    }
    let request
    try {
      request = Buffer.from(JSON.stringify({ operation, args, root, cwd }), 'utf8')
    } catch {
      throw failure('FS_INVALID_ARGUMENT', 'Remote file arguments must be JSON-serializable.')
    }
    if (request.length > MAX_INPUT) throw failure('FS_TOO_LARGE', 'The remote file request exceeds its size limit.')

    const controller = new AbortController()
    const onCallerAbort = () => controller.abort(cancellation(signal))
    signal?.addEventListener('abort', onCallerAbort, { once: true })
    if (signal?.aborted) onCallerAbort()
    const timer = setTimeout(() => controller.abort(failure('REMOTE_TIMEOUT', 'The remote file operation timed out.')), DEADLINE_MS)
    let rejectOnAbort
    try {
      // Bound connection setup, too. If open ignores cancellation and yields a child late,
      // close it without sending a request, especially for mutations.
      const cancelled = new Promise((_, reject) => {
        rejectOnAbort = () => reject(controller.signal.reason)
        controller.signal.addEventListener('abort', rejectOnAbort, { once: true })
        if (controller.signal.aborted) rejectOnAbort()
      })
      const operationResult = (async () => {
        controller.signal.throwIfAborted()
        let child
        try {
          child = await this.transport.open(environment, SOURCE, { signal: controller.signal })
        } catch (error) {
          throw controller.signal.aborted ? controller.signal.reason : error
        }
        try {
          controller.signal.throwIfAborted()
          beforeSend?.()
        } catch (error) {
          stop(child)
          throw error
        }
        return exchange(child, operation, request, controller.signal)
      })()
      return await Promise.race([operationResult, cancelled])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onCallerAbort)
      controller.signal.removeEventListener('abort', rejectOnAbort)
    }
  }
}
