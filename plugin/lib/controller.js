import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { checkCommand, runCommand } from './command.js';
import { anchoredWorkspaceId, canonicalPath, coordinate, IDENTIFIER, remoteMarked, RemoteError, SESSION_ID, SESSION_KEY, signals } from './coordinates.js';
import { LIMITS, parseState, plain, titleOkay } from './state.js';
import { validateEnvironment } from './transport.js';

const bad = message => new RemoteError('REMOTE_BAD_REQUEST', message);
const notFound = message => new RemoteError('REMOTE_NOT_FOUND', message, 404);
const conflict = (code, message) => new RemoteError(code, message, 409);
const unbound = () => new RemoteError('REMOTE_SESSION_UNBOUND', 'Open a session from an available remote workspace. This session has no active remote binding.', 409);
const MUTATIONS = new Set(['write', 'edit', 'apply_patch']);
const READ_OPERATIONS = new Set(['read', 'glob', 'grep', 'stat']);
const LIMIT_ACTIVE_FILES = 16;
const LIMIT_ACTIVE_COMMANDS = 8;
const TERMINAL_SIZE = { cols: 500, rows: 300 };

function fields(value, ...allowed) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) throw bad('Unexpected request fields.');
}

function idValue(id) {
  if (typeof id !== 'string' || !IDENTIFIER.test(id)) throw bad('Invalid environment or workspace identity.');
  return id;
}

function nameValue(value, field) {
  if (typeof value !== 'string' || !titleOkay(value.trim())) throw bad(`${field} must contain 1–100 characters.`);
  return value.trim();
}

function optionalPath(value) {
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && Buffer.byteLength(value) <= 4096) {
    const path = posix.normalize(value).replace(/\/+$/, '') || '/';
    if (!value.includes('\0') && canonicalPath(path)) return path;
  }
  throw bad('Use an absolute Linux path.');
}

function commandCwd(root, workdir) {
  if (workdir === undefined) return root;
  if (typeof workdir !== 'string' || workdir.includes('\0') || workdir.startsWith('//') || /^\w+:/.test(workdir)
      || workdir.includes('\\') || Buffer.byteLength(workdir) > 4096) throw bad('Use a Linux working-directory path.');
  const cwd = posix.resolve(root, workdir);
  if (!(cwd === root || cwd.startsWith(root === '/' ? '/' : `${root}/`))) throw bad('The working directory must stay inside the remote workspace.');
  return cwd;
}

function terminalId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9_-]{12,96}$/i.test(value)) throw bad('Invalid terminal identity.');
  return value;
}

function dimensions(req) {
  const { cols, rows } = req;
  for (const key of ['cols', 'rows']) if (!Number.isInteger(req[key]) || req[key] < 1 || req[key] > TERMINAL_SIZE[key]) {
    throw bad('Terminal dimensions are outside the supported range.');
  }
  return { cols, rows };
}

function safeText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 500);
}

export function problem(error) {
  if (error instanceof RemoteError || (typeof error?.code === 'string' && /^(?:FS_|REMOTE_|TERMINAL_|ABORT_ERR$)/.test(error.code))) {
    return { code: error.code, message: safeText(error.message), status: error.status ?? (error.code === 'ABORT_ERR' ? 499 : 400) };
  }
  if (error?.code === 'ENOENT') return { code: 'REMOTE_EXECUTABLE_MISSING', message: 'A local SSH or WSL executable is unavailable.', status: 400 };
  if (error?.name === 'AbortError') return { code: 'ABORT_ERR', message: 'The operation was cancelled.', status: 499 };
  if (error?.name === 'TimeoutError') return { code: 'REMOTE_TIMEOUT', message: 'The operation timed out.', status: 504 };
  return { code: 'REMOTE_OPERATION_FAILED', message: 'The remote workspace operation failed. See the DSH host logs for details.', status: 500 };
}

export class RemoteController {
  #stored;
  #pending = Promise.resolve();
  #shutdown = new AbortController();
  #active = new Set();
  #status = new Map();

  constructor({ domain, registry, anchorRoot, transport, files, terminals, sessionApi, policy, jobs }) {
    this.domain = domain;
    this.registry = registry;
    this.anchorRoot = anchorRoot;
    this.transport = transport;
    this.files = files;
    this.terminals = terminals;
    this.sessionApi = sessionApi;
    this.policy = policy;
    this.jobs = jobs;
    this.#stored = parseState(domain.global.get());
  }

  get signal() { return this.#shutdown.signal; }

  snapshot() {
    const environments = this.#stored.environments.map(({ trust, ...env }) => {
      const status = this.#status.get(env.id);
      return { ...env, ...(trust ? { fingerprint: trust.fingerprint } : {}), ...(status ? { status } : {}) };
    });
    const sessions = new Map();
    for (const { id, workspaceId, ready } of this.#stored.sessions) {
      if (!ready) continue;
      const entries = sessions.get(workspaceId) ?? [];
      entries.push({ id });
      sessions.set(workspaceId, entries);
    }
    const workspaces = this.#stored.workspaces.flatMap(workspace => {
      const native = this.#nativeFor(workspace);
      return native ? [{ ...workspace, title: native.title, anchor: native.path, sessions: sessions.get(workspace.id) ?? [] }] : [];
    });
    return { environments, workspaces };
  }

  anchorIdentity(cwd) {
    return anchoredWorkspaceId(cwd, this.anchorRoot) ?? anchoredWorkspaceId(cwd);
  }

  #nativeFor(workspace) {
    if (workspace.nativeWorkspaceId === undefined) return undefined;
    const entity = this.registry.get(workspace.nativeWorkspaceId);
    return anchoredWorkspaceId(entity?.path, this.anchorRoot) === workspace.id ? entity : undefined;
  }

  /** Migrate old registrations once, without retitling or resurrecting native workspaces. */
  async reconcileWorkspaces(onError) {
    for (const workspace of this.#stored.workspaces) {
      try {
        if (workspace.nativeWorkspaceId === undefined) await this.#registerNative(workspace.id, this.signal);
        else if (!this.#nativeFor(workspace)) await this.nativeWorkspaceDeleted(workspace.nativeWorkspaceId);
      } catch (error) { onError(workspace, error); }
    }
  }

  #registerNative(id, signal) {
    return this.#change(async state => {
      const workspace = this.#workspace(id, state);
      if (workspace.nativeWorkspaceId !== undefined) {
        const native = this.#nativeFor(workspace);
        if (!native) throw notFound('The native workspace has been removed. Add the directory again.');
        return { anchor: native.path, nativeWorkspaceId: native.id };
      }
      const anchor = join(this.anchorRoot, id);
      await mkdir(anchor, { recursive: true });
      const directory = await realpath(anchor);
      if (!(await lstat(anchor)).isDirectory() || anchoredWorkspaceId(directory, this.anchorRoot) !== id) {
        throw conflict('REMOTE_ANCHOR_INVALID', 'The local workspace anchor is not an ordinary directory.');
      }
      const native = await this.registry.create(directory, workspace.title);
      workspace.nativeWorkspaceId = native.id;
      return { anchor: native.path, nativeWorkspaceId: native.id };
    }, signal);
  }

  /** A native deletion is authoritative. Never recreate this registration. */
  async nativeWorkspaceDeleted(nativeId) {
    const known = this.#stored.workspaces.find(w => w.nativeWorkspaceId === nativeId);
    const cancel = id => {
      this.#cancel(op => op.workspaceId === id);
      return this.terminals.closeWorkspace(id);
    };
    // Revocation takes effect immediately (the registry no longer resolves the
    // id); queued work also observes the deletion if it raced a registration.
    const closed = known && cancel(known.id);
    const removed = await this.#change(state => {
      const workspace = state.workspaces.find(w => w.nativeWorkspaceId === nativeId);
      if (!workspace) return undefined;
      state.workspaces = state.workspaces.filter(w => w !== workspace);
      state.sessions = state.sessions.filter(s => s.workspaceId !== workspace.id);
      return workspace.id;
    }, this.signal, id => id !== undefined);
    await closed;
    if (removed === undefined) return;
    if (removed !== known?.id) await cancel(removed);
    // Only our empty directory is eligible. Never touch remote files or logs.
    await rmdir(join(this.anchorRoot, removed)).catch(() => {});
  }

  #registeredWorkspace(id) {
    const workspace = this.#stored.workspaces.find(item => item.id === id);
    return workspace && this.#nativeFor(workspace) ? workspace : undefined;
  }

  /** Resolve the registered remote workspace an anchor directory belongs to. */
  workspaceForAnchor(cwd) {
    return this.#registeredWorkspace(this.anchorIdentity(cwd));
  }

  /** Route for an anchor directory: its workspace plus the environment to reach it. */
  routeForAnchor(cwd) {
    const workspace = this.workspaceForAnchor(cwd);
    if (workspace === undefined) return undefined;
    return { workspace, environment: this.#environment(workspace.environmentId) };
  }

  /** Route for a registered workspace identity. */
  routeForWorkspace(id) {
    const workspace = this.#registeredWorkspace(id);
    if (workspace === undefined) return undefined;
    return { workspace, environment: this.#environment(workspace.environmentId) };
  }

  hasBinding(id) {
    return this.#stored.sessions.some(entry => entry.id === id);
  }

  /**
   * Adopt a Session DSH started natively inside an anchor workspace. The
   * binding is the authority from then on; the Session keeps its own identity.
   */
  async adopt(id, workspaceId, signal) {
    if (typeof id !== 'string' || !SESSION_KEY.test(id)) throw bad('Invalid session identity.');
    await this.#change(state => {
      const workspace = this.#workspace(workspaceId, state);
      if (!this.#nativeFor(workspace)) throw unbound();
      if (state.sessions.some(entry => entry.id === id)) return false;
      // Discard interrupted creates from the retired standalone Session endpoint.
      state.sessions = state.sessions.filter(entry => entry.ready);
      if (state.sessions.length >= LIMITS.sessions) throw conflict('REMOTE_LIMIT', 'The number of remote sessions reached its limit.');
      state.sessions.unshift({ id, workspaceId, ready: true });
      return true;
    }, signal, Boolean);
  }

  #change(apply, signal, commit = () => true) {
    const work = this.#pending.then(async () => {
      signals(this.signal, signal).throwIfAborted();
      const state = structuredClone(this.#stored);
      const value = await apply(state);
      if (commit(value)) {
        const checked = parseState(state);
        await this.domain.global.set(checked);
        this.#stored = checked;
      }
      return value;
    });
    this.#pending = work.then(() => {}, () => {});
    return work;
  }

  #environment(id, state = this.#stored) {
    const env = state.environments.find(x => x.id === idValue(id));
    if (!env) throw notFound('The remote environment no longer exists.');
    return env;
  }

  #workspace(id, state = this.#stored) {
    const workspace = state.workspaces.find(x => x.id === idValue(id));
    if (!workspace) throw notFound('The remote workspace no longer exists.');
    return workspace;
  }

  #boundRoute(id) {
    const binding = this.#stored.sessions.find(entry => entry.id === id);
    const route = binding?.ready ? this.routeForWorkspace(binding.workspaceId) : undefined;
    if (!route) throw unbound();
    return route;
  }

  isPreviewScope({ sessionId, workspaceRoot }) {
    return this.hasBinding(sessionId) || this.anchorIdentity(workspaceRoot) !== undefined
      || remoteMarked({ id: sessionId, cwd: workspaceRoot });
  }

  // workspaceFiles already resolved this scope from a real Session header.
  // Previewing history must not activate an Agent. The durable binding, exact
  // coordinate and still-registered workspace are the read authority instead.
  openPreview({ sessionId, workspaceRoot }) {
    const resolve = () => {
      this.signal.throwIfAborted();
      const route = this.#boundRoute(sessionId);
      const legacy = SESSION_ID.test(sessionId) && workspaceRoot === coordinate(sessionId);
      if (!legacy && this.anchorIdentity(workspaceRoot) !== route.workspace.id) throw unbound();
      return route;
    };
    const { workspace, environment } = resolve();
    const check = () => { if (resolve().workspace.id !== workspace.id) throw unbound(); };
    const file = (operation, args, signal) => this.#track({ workspace, environment, kind: 'file' }, signal, async s => {
      check();
      const result = await this.files.run(environment, operation, args, { root: workspace.path, cwd: workspace.path, signal: s, beforeSend: check });
      s.throwIfAborted();
      check();
      return result;
    });
    return {
      stat: (path, signal) => file('stat', { file_path: path }, signal),
      read: (path, offset, limit, signal) => file('preview', { file_path: path, offset, limit }, signal),
    };
  }

  hasCoordinate(cwd) {
    if (typeof cwd !== 'string' || this.signal.aborted) return false;
    if (this.anchorIdentity(cwd) !== undefined) return this.workspaceForAnchor(cwd) !== undefined;
    const id = cwd.split(/[\\/]/u).at(-1);
    if (!SESSION_ID.test(id) || cwd !== coordinate(id)) return false;
    try { this.#boundRoute(id); return true; }
    catch { return false; }
  }

  assertAgent(agent) {
    const header = agent?.session?.header;
    if (!header || agent.id !== header.id || this.sessionApi.getAgent(header.id) !== agent
      || !this.sessionApi.hasRemotePreset(agent)) throw unbound();
    const route = this.#boundRoute(header.id);
    const isLegacy = SESSION_ID.test(header.id) && header.cwd === coordinate(header.id);
    if (!isLegacy && this.anchorIdentity(header.cwd) !== route.workspace.id) throw unbound();
    this.signal.throwIfAborted();
    return route;
  }

  isRemoteAgent(agent) {
    const session = agent?.session;
    // Reserve anchors even after deletion and before adoption: a stale or
    // unbound remote Session must never select the local tools.
    return session != null && (remoteMarked(session.header) || this.anchorIdentity(session.header.cwd) !== undefined
      || this.hasBinding(session.header.id) || this.sessionApi.isRemotePreset(agent));
  }

  describe(agent) {
    if (!agent) return '';
    try {
      const { workspace, environment } = this.assertAgent(agent);
      return `Remote ${environment.kind === 'ssh' ? 'SSH' : 'WSL'} working directory: ${JSON.stringify(workspace.path)}.`;
    } catch { return 'This session has no available remote workspace.'; }
  }

  describePolicy(agent) {
    if (!agent) return '';
    try { this.assertAgent(agent); }
    catch { return 'Remote file access is unavailable.'; }
    const mode = this.policy.mode(agent);
    const files = mode === 'workspace-write' || mode === 'danger-full-access'
      ? `Remote file policy: ${mode}. File tools are confined to the remote workspace.`
      : 'Remote file policy: read-only. File tools cannot change remote files.';
    const bash = mode !== 'danger-full-access'
      ? 'Remote Bash is unavailable in this permission mode because there is no remote process sandbox.'
      : this.policy.approval(agent.session) === 'never'
        ? 'Remote Bash runs without a sandbox under this session’s Full access; approval prompts are disabled.'
        : 'Remote Bash runs without a sandbox and requires approval for each command.';
    return `${files} ${bash}`;
  }

  async #track({ workspace, environment, kind }, signal, run) {
    const cap = kind === 'command' ? LIMIT_ACTIVE_COMMANDS : LIMIT_ACTIVE_FILES;
    if ([...this.#active].filter(op => kind === 'command' ? op.kind === 'command' : op.kind !== 'command').length >= cap) {
      throw conflict('REMOTE_BUSY', 'Too many active remote operations; wait for one to finish.');
    }
    const controller = new AbortController();
    const lease = { controller, workspaceId: workspace?.id, environmentId: environment?.id, kind };
    const operationSignal = signals(this.signal, controller.signal, signal);
    operationSignal.throwIfAborted();
    this.#active.add(lease);
    try {
      lease.done = Promise.resolve().then(() => { operationSignal.throwIfAborted(); return run(operationSignal); });
      return await lease.done;
    } finally { this.#active.delete(lease); }
  }

  async #probe(environment, run) {
    try {
      const result = await run();
      if (this.#stored.environments.some(x => x.id === environment.id)) this.#status.set(environment.id, { state: 'ok' });
      return result;
    } catch (error) {
      const { code, message } = problem(error);
      if (code !== 'ABORT_ERR' && this.#stored.environments.some(x => x.id === environment.id)) this.#status.set(environment.id, { state: 'error', code, message });
      throw error;
    }
  }

  #fileRoute(agent, mutates) {
    const route = this.assertAgent(agent);
    if (mutates && !['workspace-write', 'danger-full-access'].includes(this.policy.mode(agent))) {
      throw new RemoteError('FS_SANDBOX_DENIED', 'Remote file changes require Workspace Write or Full access in this session.', 403);
    }
    return route;
  }

  async file(agent, operation, args, signal) {
    const mutates = MUTATIONS.has(operation);
    if (!READ_OPERATIONS.has(operation) && !mutates) throw bad('Unsupported remote file operation.');
    const { workspace, environment } = this.#fileRoute(agent, mutates);
    const check = () => this.#fileRoute(agent, mutates);
    try {
      return await this.#track({ workspace, environment, kind: 'file' }, signal, s => {
        check();
        return this.files.run(environment, operation, args, { root: workspace.path, cwd: workspace.path, signal: s, beforeSend: check });
      });
    } catch (error) {
      if (mutates && /^(?:ABORT_ERR$|REMOTE_(?:TIMEOUT|CONNECTION_FAILED|HELPER_FAILED|OUTPUT_LIMIT|PROTOCOL_ERROR))/.test(error.code ?? '')) {
        error.message += ' The file operation may have taken effect; inspect the remote state before retrying.';
      }
      throw error;
    }
  }

  #commandRoute(agent) {
    const route = this.assertAgent(agent);
    if (this.policy.mode(agent) !== 'danger-full-access') {
      throw new RemoteError('REMOTE_COMMAND_DENIED', 'Remote Bash needs DSH Full access; the Windows/local sandbox cannot confine these commands. Switch this session’s permission preset.', 403);
    }
    return route;
  }

  async shell(exec, args) {
    const agent = exec.agent;
    const { workspace, environment } = this.#commandRoute(agent);
    const cwd = commandCwd(workspace.path, args.workdir);
    const { command, timeout_ms: timeoutMs = 60_000 } = args;
    checkCommand(command, timeoutMs);
    const target = environment.kind === 'wsl' ? `WSL ${environment.distribution}`
      : `SSH ${environment.user}@${environment.host} (port ${environment.port})`;
    const preview = command.length > 240 ? `${command.slice(0, 240)}…` : command;
    const approval = this.policy.approval(agent.session);
    // Full access is standing authority; never means there is no approval
    // channel, not that a requested escalation would be granted.
    if (approval !== 'never') {
      const given = await this.policy.ask({ ...exec, signal: signals(exec.signal, this.signal) },
        `Run Bash on ${target} in ${JSON.stringify(cwd)} without a remote sandbox. Command: ${JSON.stringify(preview)}`);
      if (given !== 'allowed-once') {
        const detail = given === 'cancelled' ? 'was cancelled'
          : given === 'unavailable' ? 'could not reach an approval answerer' : 'was not granted';
        throw new RemoteError('REMOTE_COMMAND_DENIED', `Remote command approval ${detail}; the command did not run.`, 403);
      }
    }
    const check = () => {
      const current = this.#commandRoute(agent);
      if (current.workspace.id !== workspace.id || this.policy.approval(agent.session) !== approval) {
        throw new RemoteError('REMOTE_COMMAND_DENIED', 'The target or session approval policy changed before launch; submit a new command.', 403);
      }
    };
    exec.signal.throwIfAborted();
    check();
    const run = (signal, onOutput) => this.#track({ workspace, environment, kind: 'command' }, signal, s => {
      check();
      return runCommand(this.transport, environment, { command, root: workspace.path, cwd, timeoutMs, signal: s, onOutput, beforeSend: check });
    });
    if (!args.run_in_background) return run(exec.signal);
    const jobId = this.jobs.start({
      kind: 'bash', label: safeText(args.description).slice(0, 120) || 'Remote Bash', owner: agent.id,
      ...(exec.callId ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId } } : {}),
      outputLimitBytes: 65_536,
      run: job => {
        const cancel = new AbortController();
        return {
          cancel: () => cancel.abort(),
          done: run(cancel.signal, (channel, text) => job.append(text, { channel })).then(result => {
            const { timedOut, exitCode, signal } = result;
            const end = signal === null ? `exit code ${exitCode}` : `signal ${signal}`;
            const detail = `Remote ${end}${timedOut ? ' (timed out)' : ''}`;
            return { status: !timedOut && exitCode === 0 ? 'completed' : 'failed', detail };
          }, error => ({ status: cancel.signal.aborted ? 'killed' : 'failed', detail: safeText(error.message) })),
        };
      },
    });
    return { jobId };
  }

  guard(exec, isAllowed) {
    if (!this.isRemoteAgent(exec.agent)) return;
    try { this.assertAgent(exec.agent); }
    catch (error) { return error.message; }
    if (!isAllowed()) return 'This capability is not available in a remote workspace.';
  }

  async handle(request, requestSignal) {
    const signal = signals(this.signal, requestSignal);
    signal.throwIfAborted();
    if (!plain(request) || typeof request.action !== 'string') throw bad('A remote workspace action is required.');
    const { action, ...req } = request;
    switch (action) {
      case 'list': fields(req); return this.snapshot();
      case 'distributions': fields(req); return this.#track({ kind: 'browse' }, signal, s => this.transport.listWsl(s));
      case 'saveEnvironment': {
        fields(req, 'environment');
        const env = req.environment;
        if (env?.kind === 'ssh') fields(env, 'kind', 'label', 'host', 'port', 'user', 'identityFile');
        else fields(env, 'kind', 'label', 'distribution');
        const label = nameValue(env.label, 'Environment name');
        const connection = validateEnvironment(env);
        await this.#change(state => {
          if (state.environments.length >= LIMITS.environments) throw conflict('REMOTE_LIMIT', 'Too many remote environments.');
          state.environments.push({ ...connection, label, id: randomUUID() });
        }, signal);
        break;
      }
      case 'removeEnvironment': {
        fields(req, 'id');
        await this.#change(state => {
          const env = this.#environment(req.id, state);
          if (state.workspaces.some(w => w.environmentId === env.id)) throw conflict('REMOTE_ENV_IN_USE', 'Remove all workspaces for this environment first.');
          state.environments = state.environments.filter(x => x.id !== env.id);
        }, signal);
        this.#status.delete(req.id);
        this.#cancel(x => x.environmentId === req.id);
        break;
      }
      case 'scanHost': {
        fields(req, 'id');
        const environment = this.#environment(req.id);
        return this.#track({ environment, kind: 'browse' }, signal, s => this.transport.scan(environment, s));
      }
      case 'trustHost': {
        fields(req, 'id', 'key', 'fingerprint');
        const environment = this.#environment(req.id);
        if (environment.kind !== 'ssh' || environment.trust) throw conflict('REMOTE_TRUST_FIXED', 'Only an unpinned SSH environment can be trusted.');
        if (typeof req.key !== 'string' || req.key.length > 8192 || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(req.fingerprint)) throw bad('Invalid SSH host-key selection.');
        const scanned = await this.#track({ environment, kind: 'browse' }, signal, s => this.transport.scan(environment, s));
        const trust = scanned.find(key => key.key === req.key && key.fingerprint === req.fingerprint);
        if (!trust) throw conflict('REMOTE_HOST_KEY_CHANGED', 'The selected host key is no longer advertised. Check the fingerprint outside DSH and scan again.');
        await this.#change(state => {
          const current = this.#environment(req.id, state);
          if (current.trust) throw conflict('REMOTE_TRUST_FIXED', 'The environment already has a pinned SSH host key.');
          current.trust = trust;
        }, signal);
        break;
      }
      case 'test':
      case 'browse': {
        fields(req, 'id', ...(action === 'browse' ? ['path'] : []));
        const environment = this.#environment(req.id);
        const path = optionalPath(req.path);
        const result = await this.#probe(environment, () => this.#track({ environment, kind: 'browse' }, signal, s => this.files.run(environment, 'browse', { path }, { signal: s })));
        return action === 'test' ? { home: result.path, path: result.path } : result;
      }
      case 'addWorkspace': {
        fields(req, 'environmentId', 'path', 'title');
        const environment = this.#environment(req.environmentId);
        const path = optionalPath(req.path);
        if (!path) throw bad('Choose a remote directory.');
        const result = await this.#track({ environment, kind: 'browse' }, signal, s => this.files.run(environment, 'stat', { file_path: path }, { signal: s }));
        if (result.kind !== 'directory' || !canonicalPath(result.path)) throw bad('The selected remote path is not a directory.');
        const title = req.title === undefined ? safeText(posix.basename(result.path)).slice(0, 100).trim() || '/' : nameValue(req.title, 'Workspace name');
        // Record the mapping first. If preparation is interrupted, retry finds
        // the same ID/anchor instead of creating another native workspace.
        const { id } = await this.#change(state => {
          this.#environment(environment.id, state);
          const existing = state.workspaces.find(w => w.environmentId === environment.id && w.path === result.path);
          if (existing) return { id: existing.id, added: false };
          if (state.workspaces.length >= LIMITS.workspaces) throw conflict('REMOTE_LIMIT', 'Too many remote workspaces.');
          const id = randomUUID();
          state.workspaces.unshift({ id, environmentId: environment.id, path: result.path, title });
          return { id, added: true };
        }, signal, value => value.added);
        return this.#registerNative(id, this.signal);
      }
      case 'terminalOpen': {
        fields(req, 'id', 'cols', 'rows');
        const route = this.routeForWorkspace(idValue(req.id));
        if (!route) throw notFound('The remote workspace no longer exists.');
        const { workspace, environment } = route;
        const size = dimensions(req);
        return this.#track({ workspace, environment, kind: 'terminal' }, signal, s => {
          if (!this.#nativeFor(workspace)) throw notFound('The remote workspace no longer exists.');
          return this.terminals.open(environment, { workspaceId: workspace.id, cwd: workspace.path, ...size, signal: s });
        });
      }
      case 'terminalRead': {
        fields(req, 'terminalId', 'offset');
        if (!Number.isSafeInteger(req.offset) || req.offset < 0) throw bad('Invalid terminal output cursor.');
        return this.terminals.read(terminalId(req.terminalId), req.offset, signal);
      }
      case 'terminalWrite': {
        fields(req, 'terminalId', 'data');
        if (typeof req.data !== 'string' || !req.data || Buffer.byteLength(req.data) > 16_384) throw bad('Terminal input must contain at most 16 KiB.');
        await this.terminals.write(terminalId(req.terminalId), req.data, signal);
        return {};
      }
      case 'terminalResize': {
        fields(req, 'terminalId', 'cols', 'rows');
        const { cols, rows } = dimensions(req);
        await this.terminals.resize(terminalId(req.terminalId), cols, rows, signal);
        return {};
      }
      case 'terminalClose': fields(req, 'terminalId'); await this.terminals.close(terminalId(req.terminalId)); return {};
      default: throw bad('Unknown remote workspace action.');
    }
    return this.snapshot();
  }

  #cancel(match) { for (const op of this.#active) if (match(op)) op.controller.abort(); }

  async dispose() {
    this.#shutdown.abort();
    await Promise.allSettled([...this.#active].map(op => op.done));
    try { await this.terminals.dispose(); }
    finally { await this.#pending; await this.domain.close(); }
  }
}
