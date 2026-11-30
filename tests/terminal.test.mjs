import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RemoteTerminals } from '../plugin/lib/terminal.js'
import { Transport } from '../plugin/lib/transport.js'

const WINDOWS = process.platform === 'win32'
const SOURCE = readFileSync(new URL('../plugin/lib/terminal.py', import.meta.url), 'utf8')
const ENVIRONMENT = { kind: 'wsl', distribution: process.env.DSH_TEST_WSL_DISTRO || 'Debian' }
const SETTINGS = { workspaceId: 'workspace', cwd: '/tmp' }
const TEST_TIMEOUT = { timeout: 15_000 }
const final = state => ['closed', 'error', 'exited'].includes(state)
const jsonLine = value => `${JSON.stringify(value)}\n`

function linuxPython(source, ...args) {
  const python = ['python3', '-I', '-u', '-c', source, ...args]
  return WINDOWS
    ? ['wsl.exe', ['--distribution', ENVIRONMENT.distribution, '--cd', '/tmp', '--exec', ...python]]
    : [python[0], python.slice(1)]
}

function runLinux(source, ...args) {
  const [command, argv] = linuxPython(source, ...args)
  return execFileSync(command, argv, { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim()
}

let missingLinux = false
if (WINDOWS || process.platform === 'linux') {
  try {
    missingLinux = runLinux('import pty, sys; print(sys.platform)') !== 'linux'
  } catch {
    missingLinux = true
  }
} else {
  missingLinux = true
}
const linuxTest = { ...TEST_TIMEOUT, skip: missingLinux && 'Requires Linux Python 3 or a WSL distro (DSH_TEST_WSL_DISTRO; default Debian)' }

function linuxFixture(t) {
  const cwd = runLinux('import tempfile; print(tempfile.mkdtemp(prefix="dsh-pty-"))')
  t.after(() => runLinux('import shutil, sys; shutil.rmtree(sys.argv[1])', cwd))
  return cwd
}

function realTransport() {
  // Exercise the production launcher on Windows. On native Linux the launcher
  // has no local mode, so the test transport implements just the same pipes.
  return WINDOWS ? new Transport() : {
    async open(_environment, source, { signal }) {
      const [command, args] = linuxPython(source)
      const child = spawn(command, args, { signal, stdio: ['pipe', 'pipe', 'pipe'] })
      await once(child, 'spawn')
      return child
    },
  }
}

async function readUntil(terminals, terminalId, predicate, { offset = 0, timeout = 6000 } = {}) {
  let collected = ''
  const deadline = performance.now() + timeout
  do {
    const result = terminals.read(terminalId, offset)
    collected = result.truncated ? result.text : collected + result.text
    offset = result.next
    if (predicate(result, collected)) return { ...result, collected }
    if (final(result.state) && !result.text) break
    await delay(15)
  } while (performance.now() < deadline)
  assert.fail(`Terminal did not reach expected state. Output tail: ${JSON.stringify(collected.slice(-300))}`)
}

async function readFinal(terminals, terminalId, options) {
  return readUntil(terminals, terminalId, result => final(result.state) && !result.text, options)
}

class FakeChild extends EventEmitter {
  constructor(onFrame) {
    super()
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.exitCode = this.signalCode = null
    this.operations = []
    this.kills = []
    let buffer = ''
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', chunk => {
      buffer += chunk
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const frame = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        this.operations.push(frame)
        onFrame(this, frame)
      }
    })
    this.stdin.on('end', () => this.finish(0, null))
  }

  send(frame) {
    this.stdout.write(jsonLine(frame))
  }

  finish(code = 0, signal = null) {
    if (this.finished) return
    this.finished = true
    this.exitCode = code
    this.signalCode = signal
    this.stdin.destroy()
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => this.emit('close', code, signal))
  }

  kill(signal) {
    this.kills.push(signal)
    this.finish(null, signal)
    return true
  }
}

function fakeTransport(handler = (child, frame) => {
  if (frame.op === 'start') child.send({ type: 'ready' })
}) {
  const children = []
  return {
    children,
    async open(environment, source, { signal }) {
      assert.equal(environment, ENVIRONMENT)
      assert.equal(source, SOURCE, 'transport gets only the static source, no cwd or data interpolation')
      assert.ok(signal instanceof AbortSignal)
      const child = new FakeChild(handler)
      children.push(child)
      return child
    },
  }
}

test('counts in-flight starts globally and closes only the selected workspace', TEST_TIMEOUT, async t => {
  const transport = fakeTransport()
  const terminals = new RemoteTerminals(transport)
  t.after(() => terminals.dispose())
  const starts = Array.from({ length: 8 }, (_, index) => terminals.open(ENVIRONMENT, {
    ...SETTINGS, workspaceId: index < 6 ? 'one' : 'two',
  }))
  await assert.rejects(terminals.open(ENVIRONMENT, SETTINGS), { code: 'TERMINAL_LIMIT' })
  const sessions = await Promise.all(starts)
  assert.equal(new Set(sessions.map(it => it.terminalId)).size, 8)
  await terminals.closeWorkspace('one')
  for (let index = 0; index < sessions.length; index++) {
    const { terminalId } = sessions[index]
    assert.equal(terminals.read(terminalId, 0).state, index < 6 ? 'closed' : 'open')
  }
  await terminals.close(sessions[0].terminalId)
  assert.equal(transport.children[0].operations.filter(frame => frame.op === 'close').length, 1)
  const { terminalId } = await terminals.open(ENVIRONMENT, SETTINGS)
  assert.ok(!sessions.some(it => it.terminalId === terminalId))
  await terminals.dispose()
  assert.throws(() => terminals.read(terminalId, 0), { code: 'TERMINAL_NOT_FOUND' })
  await assert.rejects(terminals.open(ENVIRONMENT, SETTINGS), { code: 'TERMINAL_DISPOSED' })
})

test('bounds data and pending controls, validates cursors, and never replays on cancel', TEST_TIMEOUT, async t => {
  const transport = fakeTransport()
  const terminals = new RemoteTerminals(transport)
  t.after(() => terminals.dispose())
  await assert.rejects(terminals.open(ENVIRONMENT, { ...SETTINGS, cwd: '/tmp/../tmp' }), { code: 'TERMINAL_CWD' })
  await assert.rejects(terminals.open(ENVIRONMENT, { ...SETTINGS, cols: 501 }), { code: 'TERMINAL_DIMENSIONS' })
  assert.equal(transport.children.length, 0)
  const { terminalId } = await terminals.open(ENVIRONMENT, SETTINGS)
  await assert.rejects(terminals.close('random-id'), { code: 'TERMINAL_NOT_FOUND' })
  assert.throws(() => terminals.read(terminalId, -1), { code: 'TERMINAL_OFFSET' })
  assert.throws(() => terminals.read(terminalId, 1), { code: 'TERMINAL_OFFSET' })
  await assert.rejects(terminals.write(terminalId, ''), { code: 'TERMINAL_INPUT' })
  await assert.rejects(terminals.write(terminalId, '\udc00'), { code: 'TERMINAL_INPUT' })
  await assert.rejects(terminals.write(terminalId, '🌍'.repeat(4097)), { code: 'TERMINAL_INPUT' })
  await assert.rejects(terminals.resize(terminalId, 80, 301), { code: 'TERMINAL_DIMENSIONS' })
  const controller = new AbortController()
  const queue = Array.from({ length: 16 }, (_, index) => assert.rejects(
    terminals.write(terminalId, `ordered ${index}`, index === 0 ? controller.signal : undefined),
    { code: 'TERMINAL_ABORTED' },
  ))
  await assert.rejects(terminals.write(terminalId, 'not sent'), { code: 'TERMINAL_BUSY' })
  controller.abort()
  await Promise.all(queue)
  await terminals.close(terminalId)
  assert.equal(terminals.read(terminalId, 0).state, 'error')
  assert.deepEqual(transport.children[0].operations.filter(it => it.op === 'write').map(it => [it.id, it.data]),
    Array.from({ length: 16 }, (_, index) => [index + 1, `ordered ${index}`]))
  await assert.rejects(terminals.write(terminalId, 'ended'), { code: 'TERMINAL_NOT_OPEN' })
})

test('assembles fragmented frames and UTF-8, rejecting corrupt protocol explicitly', TEST_TIMEOUT, async t => {
  const transport = fakeTransport((child, frame) => {
    if (frame.op !== 'start') return
    child.stdout.write('{"ty')
    child.stdout.write('pe":"ready"}\n')
    const globe = Buffer.from('A🌍')
    for (const bytes of [globe.subarray(0, 3), globe.subarray(3)]) {
      child.send({ type: 'data', data: bytes.toString('base64') })
    }
  })
  const terminals = new RemoteTerminals(transport)
  t.after(() => terminals.dispose())
  const { terminalId } = await terminals.open(ENVIRONMENT, SETTINGS)
  const output = terminals.read(terminalId, 0)
  assert.deepEqual(output, { state: 'open', text: 'A🌍', next: 3, truncated: false })
  assert.throws(() => terminals.read(terminalId, 2), { code: 'TERMINAL_OFFSET' })
  transport.children[0].stdout.write('x'.repeat(16 * 1024 + 1))
  const ended = await readFinal(terminals, terminalId)
  assert.equal(ended.state, 'error')
  assert.match(ended.error, /Invalid response/)
  assert.equal(ended.collected, 'A🌍')
})

test('real PTY uses pinned cwd, foreground Ctrl+C, UTF-8, dimensions, and exit code', linuxTest, async t => {
  const cwd = linuxFixture(t)
  const terminals = new RemoteTerminals(realTransport())
  t.after(() => terminals.dispose())
  const { terminalId } = await terminals.open(ENVIRONMENT, { ...SETTINGS, cwd, cols: 71, rows: 19 })
  await terminals.write(terminalId,
    'test -t 0 && test -t 1 && test -t 2 && { printf "pty=%s:%s\\n" "$TERM" "$(pwd -P)"; stty size; }; stty -echo\n')
  const first = await readUntil(terminals, terminalId, (_, text) => text.includes('19 71\r\n'))
  assert.ok(first.collected.includes(`pty=dumb:${cwd}\r\n`))
  await terminals.resize(terminalId, 104, 37)
  await terminals.write(terminalId, 'stty size; printf "%s\\n" "你好, 🌍"\n')
  const resized = await readUntil(terminals, terminalId, (_, text) => text.includes('你好, 🌍\r\n'), { offset: first.next })
  assert.ok(resized.collected.includes('37 104\r\n'))
  await terminals.write(terminalId, `python3 -c 'import time; print("ready-to-interrupt", flush=True); time.sleep(8)'\n`)
  const sleeping = await readUntil(terminals, terminalId, (_, text) => text.includes('ready-to-interrupt\r\n'), { offset: resized.next })
  await terminals.write(terminalId, '\x03')
  await terminals.write(terminalId, 'printf "interrupted=%s\\n" "$?"; exit 23\n')
  const ended = await readFinal(terminals, terminalId, { offset: sleeping.next, timeout: 4000 })
  assert.equal(ended.state, 'exited')
  assert.equal(ended.exitCode, 23)
  assert.ok(ended.collected.includes('interrupted=130\r\n'), JSON.stringify(ended.collected))
})

test('rejects a canonical workspace component changed to a symlink', linuxTest, async t => {
  const cwd = linuxFixture(t)
  const changed = `${cwd}/changed`
  runLinux('import os, sys; p=sys.argv[1]; os.mkdir(p+"/changed"); os.rename(p+"/changed", p+"/actual"); os.symlink(p+"/actual", p+"/changed")', cwd)
  const terminals = new RemoteTerminals(realTransport())
  t.after(() => terminals.dispose())
  for (const args of [changed, `${changed}/nested`, `${cwd}/missing`]) {
    await assert.rejects(terminals.open(ENVIRONMENT, { ...SETTINGS, cwd: args }), { code: 'TERMINAL_CWD' })
  }
})

test('output after a bounded flood can be drained using safe advancing cursors', linuxTest, async t => {
  const cwd = linuxFixture(t)
  const terminals = new RemoteTerminals(realTransport())
  t.after(() => terminals.dispose())
  const { terminalId } = await terminals.open(ENVIRONMENT, { ...SETTINGS, cwd })
  await terminals.write(terminalId, `python3 -c 'print("🌍" * 75001)'; printf "last-line\\n"; exit\n`)
  await readUntil(terminals, terminalId, result => final(result.state))
  let offset = 0
  let retained = ''
  for (let index = 0; index < 12; index++) {
    const result = terminals.read(terminalId, offset)
    assert.equal(result.state, 'exited')
    assert.equal(result.truncated, index === 0)
    assert.ok(result.text.length <= 16 * 1024)
    assert.doesNotMatch(result.text, /[\uD800-\uDFFF\uFFFD]/u)
    if (!result.text) break
    assert.ok(result.next > offset)
    retained += result.text
    offset = result.next
  }
  assert.ok(offset >= 150002, `full cursor should account for dropped text: ${offset}`)
  assert.ok(retained.length <= 128 * 1024)
  assert.ok(retained.includes('last-line\r\n'))
})

// Run the helper as a black box to model EOF/drop and a stalled reader, without
// relying on the Host being present to clean up the transport.
function rawHelper(t, source = SOURCE) {
  const [command, args] = linuxPython(source)
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  t.after(() => {
    child.stdin.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  return child
}

async function observeShell(t, cwd, source) {
  const child = rawHelper(t, source)
  const closed = once(child, 'close')
  let lines = ''
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    lines += chunk
    let nl
    while ((nl = lines.indexOf('\n')) !== -1) {
      const message = JSON.parse(lines.slice(0, nl))
      lines = lines.slice(nl + 1)
      if (message.type === 'data') output += Buffer.from(message.data, 'base64').toString('utf8')
      if (message.type === 'ready') {
        child.stdin.write(jsonLine({ op: 'write', id: 1,
          data: `python3 -c 'import os,signal,time; signal.signal(signal.SIGHUP,signal.SIG_IGN); print("lingering="+str(os.getpid()),flush=True); time.sleep(8)'\n`,
        }))
      }
    }
  })
  child.stdin.write(jsonLine({ op: 'start', cwd, cols: 80, rows: 24 }))
  const until = performance.now() + 4500
  let pid
  while (performance.now() < until && !pid) {
    await delay(15)
    pid = /lingering=(\d+)\r\n/.exec(output)?.[1]
  }
  assert.ok(pid, `expected helper to reach subprocess: ${output}`)
  return { child, closed, pid }
}

function assertStopped(pid) {
  // An unreaped zombie is already dead; it can briefly exist under the distro's init.
  const live = runLinux('import pathlib, sys; f=pathlib.Path("/proc")/sys.argv[1]/"stat"; print(f.read_text().rsplit(")",1)[1].split()[0] if f.exists() else "gone")', pid)
  assert.match(live, /^(Z|gone)$/)
}

test('remote EOF kills the process group even when output is backpressured', linuxTest, async t => {
  const cwd = linuxFixture(t)
  const { child, closed, pid } = await observeShell(t, cwd)
  child.stdout.pause()
  child.stdin.end()
  assert.equal((await closed)[0], 0)
  assertStopped(pid)
})

test('remote idle watchdog kills a hanging process without input EOF', linuxTest, async t => {
  const cwd = linuxFixture(t)
  // Test the actual watchdog logic without waiting out production's 135-second grace.
  const fast = SOURCE.replace('IDLE_TIMEOUT = 135 ', 'IDLE_TIMEOUT = 1.5 ')
  assert.notEqual(fast, SOURCE)
  const { closed, pid } = await observeShell(t, cwd, fast)
  assert.equal((await closed)[0], 1)
  assertStopped(pid)
})
