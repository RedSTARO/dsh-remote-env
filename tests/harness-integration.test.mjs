import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, posix, resolve as resolvePath } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { anchorOf, coordinate, PRESET } from '../plugin/lib/coordinates.js';
import { RemoteFiles } from '../plugin/lib/files.js';
import { Transport } from '../plugin/lib/transport.js';

// Optional, isolated integration fixture. Run from the repository root with Node >=22.
// Print a scratch-only npm manifest, then install from that directory with --ignore-scripts:
//   node -e "require('node:fs').mkdirSync('node_modules/.test-dsh', { recursive: true })"
//   node tests/harness-integration.test.mjs --print-fixture-manifest > node_modules/.test-dsh/package.json
//   npm install --prefix node_modules/.test-dsh --registry https://registry.npmjs.org/ --ignore-scripts --no-audit --no-fund
// Then: node --test tests/harness-integration.test.mjs
// DSH_REMOTE_ENV_INTEGRATION=1 makes missing fixture packages fail instead of skipping.
// No launcher, real DSH profile, HTTP listener, auth credentials, WSL, or SSH is used.
const release = '0.2.2-rc.5';
const scratch = new URL('../node_modules/.test-dsh/', import.meta.url);
const manifest = new URL('package.json', scratch);
const resolve = createRequire(manifest).resolve;
const appResolve = createRequire(new URL('../plugin/package.json', import.meta.url)).resolve;
const fixtureDependencies = {
  'js-yaml': '4.3.2',
  '@deepseek-ai/cordis': '4.1.0',
  '@deepseek-ai/cordis-plugin-loader': '1.1.0',
  '@deepseek-ai/cordis-plugin-include': '1.1.0',
  ...Object.fromEntries([
    'agent', 'agent-default-model', 'agent-instructions', 'agent-loop', 'agent-preset', 'agent-preset-registry',
    'api-gateway', 'api-remote-access', 'api-workspace-controller', 'api-workspace-files',
    'client-connection', 'fs-local', 'jobs-local', 'llm',
    'persona', 'sandbox-policy', 'scope', 'session', 'session-persistence-jsonl', 'session-projection',
    'skill', 'storage', 'storage-domain', 'storage-json', 'system-prompt', 'time-context', 'tool-executor-native',
    'tool-fs', 'tool-skill', 'tool-todo', 'tool-working-directory', 'tools', 'typert-registry', 'user-approval',
    'workspace', 'working-directory',
  ].map(name => [`@deepseek-ai/dsh-${name}`, release])),
};
if (process.argv.includes('--print-fixture-manifest')) {
  console.log(JSON.stringify({ name: 'dsh-remote-env-integration-fixture', private: true, dependencies: fixtureDependencies }, null, 2));
  process.exit(0);
}
const missingFixture = Object.keys(fixtureDependencies).filter(name => !existsSync(new URL(`node_modules/${name}/package.json`, scratch)));
const skip = missingFixture.length !== 0 && process.env.DSH_REMOTE_ENV_INTEGRATION !== '1'
  ? `Refresh the pinned fixture (missing: ${missingFixture.join(', ')}); see the setup at the top of this test.`
  : false;
const importer = specifier => import(pathToFileURL(resolve(specifier)).href);
const deepseek = name => importer(`@deepseek-ai/${name}`);
const provider = 'offline-fixture';
const modelSelection = { provider, model: 'scripted-model' };
const LOCAL_PRESET = 'fixture-local';
const workspacePath = '/fixture/project';
const secondWorkspacePath = '/fixture/other-project';
const directoryVersion = `v1:${'a'.repeat(64)}`;
const fileVersion = `v1:${'b'.repeat(64)}`;
const path = '/api/dsh-remote-env/control';
const url = `http://localhost${path}`;
const remoteNames = ['apply_patch', 'bash', 'edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output', 'read', 'skill', 'todo_write', 'working_directory', 'write'];
const localNames = ['read', 'working_directory'];
// One project skill in the bound remote workspace, as the helper returns it:
// the file head for discovery and the whole file for loading.
const remoteSkillText = ['---', 'name: fixture-skill', 'description: "Fixture remote skill for the integration test."', '---', 'Fixture remote skill body.'].join('\n') + '\n';
const remoteSkillLines = 5;
const toolNames = tools => tools.map(tool => tool.name).sort();
const text = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
const rawCall = (name, args = {}, id = `call-${name}`) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) });

function toolResult(requests, callId) {
  const result = requests.at(-1)?.messages.findLast(message => message.role === 'tool' && message.toolCallId === callId);
  assert.ok(result, `Fixture model has no tool result for ${callId}`);
  return result;
}

// A fake remote process with no spawned commands or network connections. It
// speaks the real file/command helper's newline-delimited response format.
function helperProcess(writeReply) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  function close(code) {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    child.stderr.end();
    child.stdin.end();
    child.emit('close', code);
  }
  child.kill = () => close(1);
  child.stdin.once('end', () => close(1)); // No payload, or the command lease was closed.
  child.stdin.once('data', chunk => {
    const frames = writeReply(JSON.parse(chunk.toString()));
    if (frames === null) return;
    for (const frame of frames) child.stdout.write(`${JSON.stringify(frame)}\n`);
    close(0);
  });
  return child;
}

function row(id, name = id, config) {
  return { id, name: `@deepseek-ai/dsh-${name}`, ...(config && { config }) };
}

async function mount(t) {
  assert.deepEqual(missingFixture, [], 'Refresh the fixture using the setup at the top of this test');
  for (const [name, version] of Object.entries(fixtureDependencies)) {
    // Resolve only the workspace fixture copy, never the live profile's module graph.
    const metadata = new URL(`node_modules/${name}/package.json`, scratch);
    assert.equal(JSON.parse(await readFile(metadata, 'utf8')).version, version, name);
  }
  const [cordis, loader, include, connection, llm, scope, sandbox, approval, yaml, previewTypert] = await Promise.all([
    deepseek('cordis'), deepseek('cordis-plugin-loader'), deepseek('cordis-plugin-include'),
    deepseek('dsh-client-connection'), deepseek('dsh-llm'), deepseek('dsh-scope'),
    deepseek('dsh-sandbox-policy'), deepseek('dsh-user-approval'), importer('js-yaml'),
    deepseek('dsh-api-workspace-files/typert'),
  ]);
  const root = new cordis.Context();
  const scratchPath = resolvePath(fileURLToPath(scratch));
  const work = resolvePath(await mkdtemp(join(scratchPath, 'run-')));
  assert.equal(dirname(work), scratchPath);
  // Isolate both the DSH profile/skills and the plugin's per-user native anchors.
  const fixtureHome = join(work, 'home');
  const fixtureEnv = {
    HOME: fixtureHome, USERPROFILE: fixtureHome,
    DSH_HOME: join(work, 'dsh-home'), DSH_AGENTS_HOME: join(work, 'agents-home'),
    DSH_PROFILE: 'remote-env-integration', DSH_PROFILE_DIR: join(work, 'profile'),
  };
  const originalEnv = Object.fromEntries(Object.keys(fixtureEnv).map(name => [name, process.env[name]]));
  t.after(async () => {
    try { await root.fiber.dispose(); }
    finally {
      for (const [name, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(work, { recursive: true, force: true });
    }
  });
  await mkdir(fixtureHome);
  await writeFile(join(work, 'fixture.txt'), 'local filesystem fixture\n');
  Object.assign(process.env, fixtureEnv);
  await root.plugin(loader.Loader, { baseUrl: manifest.href });
  root.provide('profileContext', {
    name: fixtureEnv.DSH_PROFILE, dir: fixtureEnv.DSH_PROFILE_DIR, home: fixtureEnv.DSH_HOME,
    cwd: work, installAnchor: fileURLToPath(manifest), startedBundles: [], overlays: [],
  });
  // Use real Connection route ownership/dispatch, but no browser auth or web carrier.
  await root.plugin(ctx => { new connection.HostConnectionService(ctx, [], {
    isAuthenticated: () => false,
    authenticateApi: () => undefined,
  }); });

  const requests = [];
  const plans = new Map();
  const agentErrors = [];
  root.on('agent/error', ({ error }) => { agentErrors.push(error); });
  class ScriptedModel extends llm.LlmAdapter {
    async *stream(request) {
      requests.push(request);
      const calls = plans.get(request.sessionId);
      plans.delete(request.sessionId);
      if (calls) {
        for (const [index, block] of calls.entries()) yield { type: 'block-end', index, block };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'text-delta', index: 0, text: 'fixture completed' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  }
  const base = [
    row('session'), row('session-projection'), row('agent'), row('llm'), row('agent-loop'),
    row('agent-default-model', 'agent-default-model', modelSelection),
    row('agent-preset-registry', 'agent-preset-registry', { default: LOCAL_PRESET }),
    row('preset-fixture-local', 'agent-preset', { id: LOCAL_PRESET, plugins: [] }),
    row('system-prompt', 'system-prompt', { personaPrefix: 'Integration fixture.' }),
    row('tools'), row('native-tool-executor', 'tool-executor-native'), row('jobs', 'jobs-local'),
    row('fs', 'fs-local'), row('working-directory', 'working-directory', { defaultDirectory: work }),
    row('tool-fs', 'tool-fs', { readImage: false, edit: false, write: false }), row('tool-working-directory'),
    row('agent-instructions', 'agent-instructions', { maxBytes: 65_536 }),
    row('skill'),
    row('sandbox-policy', 'sandbox-policy', { mode: 'read-only', workspaceRoot: work }),
    row('approval', 'user-approval', { policy: 'never' }),
    row('storage'), row('storage-json', 'storage-json', { root: join(work, 'storage') }),
    row('storage-domain', 'storage-domain', { backend: 'json' }),
    row('session-persistence-jsonl', 'session-persistence-jsonl', { root: join(work, 'session-logs') }),
    row('workspace'), row('typert', 'typert-registry'), row('remote-access', 'api-remote-access'),
    row('typert-gateway', 'api-gateway'), row('workspace-files', 'api-workspace-files'),
    row('workspace-controller', 'api-workspace-controller', { documentsDirectory: work }),
  ];
  const patch = yaml.load(await readFile(new URL('../plugin/cordis.patch.yml', import.meta.url), 'utf8'), { schema: include.entryListSchema });
  const rows = include.applyEntryPatches(base, patch, (...warning) => assert.fail(warning.join(' ')));
  // The preset declares the host-side plugins the stock standard preset uses;
  // this fixture installs only the self-contained subset, so it mounts that
  // subset (plus the bundle's own remote skill provider). The declaration
  // itself is asserted from the YAML in check.mjs.
  const fixtureHostPlugins = new Set([
    '@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-skill', '@local/dsh-remote-env/remote-skills',
  ]);
  for (const entry of rows) {
    if (entry.id === 'preset-dsh-remote-env' && Array.isArray(entry.config?.plugins)) {
      const plugins = entry.config.plugins
        .filter(child => fixtureHostPlugins.has(child.name))
        .map(child => (child.name.startsWith('@local/dsh-remote-env/')
          ? { ...child, name: pathToFileURL(appResolve(child.name)).href }
          : child));
      entry.config = { ...entry.config, plugins };
    }
  }
  const [bashHelper, fileHelper] = await Promise.all(['command.py', 'files.py'].map(file =>
    readFile(new URL(`../plugin/lib/${file}`, import.meta.url), 'utf8')));
  const observed = [];
  const transmitted = [];
  const opened = [];
  let remoteReadValue;
  let beforeReturnFromOpen;
  t.mock.method(Transport.prototype, 'open', async (environment, source, { signal }) => {
    assert.equal(environment.kind, 'wsl');
    assert.equal(environment.distribution, 'Fixture-only');
    signal.throwIfAborted();
    const kind = source === bashHelper ? 'bash' : source === fileHelper ? 'file' : assert.fail('unexpected helper source');
    const child = helperProcess(request => {
      const { operation, args, root, cwd } = request;
      if (!operation) {
        assert.equal(kind, 'bash');
        transmitted.push(request);
        if (request.command === 'fixture: wait for cancellation') return null;
        return [
          { stream: 'stdout', data: Buffer.from('fixture command').toString('base64') },
          { exitCode: 0, signal: null, timedOut: false },
        ];
      }
      assert.equal(kind, 'file');
      observed.push({ operation, args, root, cwd });
      const path = args.file_path === undefined ? undefined : posix.resolve(root ?? workspacePath, args.file_path);
      let result;
      switch (operation) {
        case 'stat': result = root && path !== root
          ? { path, kind: 'file', size: 18, version: fileVersion }
          : { path, kind: 'directory', size: 0, version: directoryVersion }; break;
        case 'preview': {
          const { offset, limit } = args;
          if (root !== '/' && path !== root && !path.startsWith(`${root}/`)) {
            return [{ ok: false, error: { code: 'FS_OUTSIDE_WORKSPACE', message: 'Outside fixture workspace.', path } }];
          }
          if (path.endsWith('/missing.mk')) return [{ ok: false, error: { code: 'FS_ENOENT', message: 'Missing fixture.', path } }];
          if (path.endsWith('/link.mk')) return [{ ok: false, error: { code: 'FS_SYMLINK', message: 'Not followed.', path } }];
          if (path.endsWith('/binary.mk')) return [{ ok: false, error: { code: 'FS_NOT_UTF8', message: 'Not UTF-8.', path } }];
          if (path.endsWith('/long.mk')) {
            result = { path, version: fileVersion, size: 150_000, text: 'x'.repeat(128 * 1024),
              startLine: 1, endLine: 1, totalLines: 1, truncated: true, lineTruncated: true };
            break;
          }
          const lines = ['first\r\n', '\n', 'second\n', 'last'];
          const page = lines.slice(offset - 1, offset - 1 + limit);
          const endLine = offset + page.length - 1;
          result = { path, version: fileVersion, size: 18, text: page.join(''), startLine: offset, endLine,
            totalLines: lines.length, truncated: endLine < lines.length };
          break;
        }
        case 'skillscan': result = { skills: root === workspacePath ? [{
          path: `${root}/.claude/skills/fixture-skill/SKILL.md`, source: 'remote-claude', rank: 300, head: remoteSkillText,
        }] : [], complete: true }; break;
        case 'read': result = path.endsWith('/fixture-skill/SKILL.md')
          ? { path, version: fileVersion, startLine: 1, endLine: remoteSkillLines, totalLines: remoteSkillLines,
              truncated: false, text: remoteSkillText }
          : (remoteReadValue?.() ?? { path, version: fileVersion, startLine: 1, endLine: 1,
              totalLines: 1, truncated: false, text: 'remote filesystem fixture\n' }); break;
        case 'glob': result = { paths: [`${root}/fixture.txt`], truncated: false, engine: 'python' }; break;
        case 'grep': result = { matches: [{ path: `${root}/fixture.txt`, line: 1, text: 'fixture' }],
          truncated: false, engine: 'python' }; break;
        case 'write': result = { path, version: fileVersion }; break;
        case 'edit': result = { path, version: fileVersion, replacements: 1 }; break;
        case 'apply_patch': result = { changes: [{ path: `${root}/fixture.txt`, action: 'update', version: fileVersion }] }; break;
        default: assert.fail(`Unexpected fixture operation: ${operation}`);
      }
      return [{ ok: true, result }];
    });
    opened.push({ kind, child });
    await beforeReturnFromOpen?.({ kind, child, signal });
    return child;
  });
  for (const entry of rows) {
    if (entry.name.startsWith('@local/dsh-remote-env')) entry.name = pathToFileURL(appResolve(entry.name)).href;
    await root.loader.create(entry);
  }
  await root.loader.await();
  // This fixture mounts just the stock file API's generated Host contribution
  // (the application mounts it automatically through the Typert loader).
  root.typert.register(previewTypert.TYPERT);
  for (const entry of root.loader.entries()) {
    assert.ok(entry.fiber, `missing loader fiber for ${entry.id}`);
    await entry.fiber;
    const missing = Object.keys(entry.fiber.inject).filter(key => entry.fiber.ctx.get(key) === undefined);
    assert.deepEqual(missing, [], `${entry.id} has unmet injections`);
  }
  await root.plugin({ name: 'scripted-offline-model', inject: ['llm'], apply(ctx) {
    ctx.llm.registerAdapter([provider], new ScriptedModel());
  } });

  const handler = root.connection.createSharedFetchHandler('/api');
  assert.equal(handler.requestBodyMode({ method: 'POST', url: new URL(url) }), 'streaming');
  async function requestControl(payload) {
    const response = await handler.fetch(new Request(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    }), root.connection.browserPeer);
    return { status: response.status, body: await response.json() };
  }
  async function control(payload) {
    const { status, body } = await requestControl(payload);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    return body.value;
  }
  const saved = await control({ action: 'saveEnvironment', environment: { kind: 'wsl', label: 'Offline WSL', distribution: 'Fixture-only' } });
  const environmentId = saved.environments[0].id;
  const addWorkspace = (path = workspacePath, title = 'Fixture remote') =>
    control({ action: 'addWorkspace', environmentId, path, title });
  const list = () => control({ action: 'list' });
  const added = await addWorkspace();
  const [{ id: workspaceId, anchor, nativeWorkspaceId }] = (await list()).workspaces;
  assert.deepEqual(added, { anchor, nativeWorkspaceId });
  assert.equal(anchor, await realpath(anchorOf(workspaceId)));
  assert.equal(dirname(dirname(dirname(anchor))), await realpath(fixtureHome), 'remote anchors must stay in the fixture home');
  assert.equal(root.workspaceRegistry.get(nativeWorkspaceId)?.path, anchor);

  // Match the native session controller's path: compose the chosen Agent preset,
  // create with the native workspace cwd, then attach the Session to that entity.
  async function createAgent(cwd, preset = LOCAL_PRESET, sessionId = `session-${randomUUID()}`) {
    const handle = await root.agents.create({
      sessionId, meta: { cwd, agentPreset: preset }, agentOptions: modelSelection,
      async setup(ctx) { await root.agentPresets.mount(ctx, preset); },
    });
    assert.equal(await root.sessions.flush(handle.agent.session), true);
    return handle;
  }
  async function newRemoteHandle(preset = PRESET, id = nativeWorkspaceId) {
    const workspace = root.workspaceRegistry.get(id);
    assert.ok(workspace, 'the native workspace must exist before creating a Session');
    const handle = await createAgent(workspace.path, preset);
    await workspace.attachSession(handle.agent.id);
    return handle;
  }
  const newRemote = async (preset, id) => (await newRemoteHandle(preset, id)).agent;
  const newLocal = async () => (await createAgent(work)).agent;
  const newAnchored = async () => newRemote(LOCAL_PRESET);
  const unloadRemoteHost = () => root.loader.resolve('dsh-remote-env').fiber.dispose();
  async function reloadRemoteHost() {
    await root.loader.update('dsh-remote-env', { disabled: false });
    await root.loader.resolve('dsh-remote-env').fiber;
  }
  async function driveTurn(agent, calls) {
    const start = requests.length;
    const errorStart = agentErrors.length;
    plans.set(agent.id, calls);
    try {
      agent.followup(llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the fixture tools.' }] }));
      await agent.whenIdle();
      return { requests: requests.slice(start), errors: agentErrors.slice(errorStart) };
    } finally {
      plans.delete(agent.id);
    }
  }
  async function runModel(agent, ...calls) {
    const turn = await driveTurn(agent, calls);
    assert.deepEqual(turn.errors, [], 'fixture model turn failed');
    return turn.requests;
  }
  async function execute(agent, ...calls) {
    const batch = await root.tools.execute({ agent, calls, signal: new AbortController().signal });
    return batch.results.map(entry => entry.result);
  }
  const setRemoteRead = read => { remoteReadValue = read; };
  const setOpenHook = fn => { beforeReturnFromOpen = fn; };
  const setSandboxMode = (agent, mode) => sandbox.setSandboxMode(agent.session, mode);
  const setApprovalPolicy = (agent, policy) => approval.setApprovalPolicy(agent.session, policy);
  return {
    root, work, scope, observed, transmitted, opened, handler, control, requestControl, list, addWorkspace,
    workspaceId, anchor, nativeWorkspaceId, environmentId, createAgent, newRemoteHandle, newRemote, newLocal, newAnchored,
    unloadRemoteHost, reloadRemoteHost, driveTurn, runModel, execute, setRemoteRead, setOpenHook, setSandboxMode, setApprovalPolicy,
  };
}

test('native workspaceFiles Remote previews source in the exact bound Session, even cold', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const local = await f.newLocal();
  const remote = await f.newRemoteHandle();
  const otherWorkspace = await f.addWorkspace(secondWorkspacePath, 'Other remote');
  const other = await f.newRemote(PRESET, otherWorkspace.nativeWorkspaceId);
  const path = 'device/xiaomi/fuxi/miku_fuxi.mk';
  const absolute = `${workspacePath}/${path}`;
  const owner = f.root.connection.browserPeer;
  const request = (method, sessionId, args, peer = owner) => ({
    namespace: 'workspaceFiles', method, args: { workspaceFileScopeId: sessionId, ...args }, peer,
  });
  const invoke = (...args) => f.root.typertGateway.invoke(request(...args));
  const read = (sessionId, path, range = {}) => invoke('read', sessionId, { path, range });

  const [first, second, native] = await Promise.all([
    read(remote.agent.id, path, { limit: 2 }),
    read(other.id, path),
    read(local.id, 'fixture.txt'),
  ]);
  assert.deepEqual(first, { absolutePath: absolute, version: fileVersion, bytes: 18,
    offset: 1, text: 'first\r\n', lines: 2, eof: false });
  assert.equal(second.absolutePath, `${secondWorkspacePath}/${path}`);
  assert.equal(native.absolutePath, join(f.work, 'fixture.txt'));
  assert.equal(native.text, 'local filesystem fixture');
  const localBytes = await invoke('readBytes', local.id, { path: 'fixture.txt', options: {} });
  assert.equal(Buffer.from(localBytes.data).toString(), 'local filesystem fixture\n');
  assert.deepEqual((await invoke('list', local.id, { path: '.' })).entries.find(entry => entry.name === 'fixture.txt'),
    { name: 'fixture.txt', type: 'file', size: 25 });

  const id = remote.agent.id;
  assert.deepEqual(await invoke('stat', id, { path }), { absolutePath: absolute, version: fileVersion, bytes: 18 });
  assert.deepEqual(await read(id, absolute, { offset: 3 }), {
    absolutePath: absolute, version: fileVersion, bytes: 18, offset: 3, text: 'second\nlast', lines: 2, eof: true,
  });
  assert.equal((await read(id, path, { offset: 5 })).lines, 0);
  for (const [name, code] of [
    ['missing.mk', 'workspace-file/not-found'], ['link.mk', 'workspace-file/not-regular-file'],
    ['binary.mk', 'workspace-file/not-text'], ['../outside.mk', 'workspace-file/outside-workspace'],
  ]) await assert.rejects(read(id, name), { code });
  await assert.rejects(read(id, 'long.mk'), error => error.code === 'workspace-file/too-large' && error.details.limit === 128 * 1024);
  await assert.rejects(read(id, path, { offset: 0 }), { code: 'gateway/bad-request' });
  await assert.rejects(read(id, 'X:/local/file.mk'), { code: 'gateway/bad-request' });
  await assert.rejects(invoke('readBytes', id, { path, options: {} }), { code: 'dsh-remote-env/preview-unavailable' });
  const changes = await f.root.typertGateway.stream(request('changes', id, { path }));
  await assert.rejects(changes[Symbol.asyncIterator]().next(), { code: 'workspace-file/watch-unsupported' });

  // Even a policy that admits the endpoint on this exact Session cannot use
  // the plugin's remote transport for a non-owner peer.
  f.root.remoteAccess.registerPolicy('fixture-viewer', {
    bindings: () => [{ role: { name: 'fixture', resource: 'session', actions: ['workspaceFiles/read'] },
      resource: { kind: 'session', id } }],
  });
  const viewer = f.root.connection.createPeer({ principal: { kind: 'fixture-viewer' }, interactions: 'none' });
  const baseline = f.observed.length;
  await assert.rejects(invoke('read', id, { path, range: {} }, viewer), error =>
    error.code === 'remote-access/denied' && /Only the DSH owner/.test(error.message));
  assert.equal(f.observed.length, baseline);

  await remote.dispose();
  assert.equal(f.root.agents.get(id), undefined);
  assert.equal((await read(id, path)).absolutePath, absolute);
  assert.equal(f.root.agents.get(id), undefined, 'a preview must not activate a cold Agent');
  await f.root.workspaceController.delete({ workspaceId: f.nativeWorkspaceId });
  await assert.rejects(read(id, path), error => error.code === 'dsh-remote-env/preview-unavailable'
    && /no active remote binding/i.test(error.message));
  assert.equal((await read(local.id, 'fixture.txt')).text, native.text);
});

test('DSH 0.2.2-rc.5 Host uses agent-scoped remote tools and native dispatch', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const local = await f.newLocal();
  const remote = await f.newRemote();
  const secondRemote = await f.newRemote();
  assert.equal(remote.session.header.cwd, f.anchor);
  assert.equal(f.root.agentPresets.composedPreset(remote.ctx), PRESET);
  assert.equal(f.root.workingDirectory.get(local.session), f.work);
  assert.equal(await f.root.workingDirectory.ensure(remote), f.anchor);
  assert.equal(await f.root.workingDirectory.ensure(local), f.work);
  const reserved = coordinate(`remote-env-${randomUUID()}`);
  await assert.rejects(f.root.workingDirectory.set(remote, f.work), { code: 'REMOTE_SESSION_UNBOUND' });
  await assert.rejects(f.root.workingDirectory.set(remote, reserved), { code: 'REMOTE_SESSION_UNBOUND' });
  assert.equal((await f.root.fs.stat(await f.root.fs.resolve(f.work))).type, 'directory');

  const remoteFibers = [...f.root.registry.values()].flatMap(runtime => [...runtime.fibers])
    .filter(fiber => fiber.name === 'remote-workspace-tools');
  assert.equal(remoteFibers.length, 2);
  for (const agent of [remote, secondRemote]) {
    const child = remoteFibers.find(fiber => fiber.parent.fiber === agent.ctx.fiber);
    assert.ok(child, 'the scoped plugin is not mounted under its owning Agent fiber');
    assert.equal(f.scope.scopeOf(child.ctx), agent);
    assert.deepEqual(toolNames(f.root.tools.schemas(agent)), remoteNames);
  }
  assert.deepEqual(toolNames(f.root.tools.schemas(local)), localNames);
  assert.equal(f.root.tools.get('read', local), f.root.tools.get('read'));
  assert.notEqual(f.root.tools.get('read', remote), f.root.tools.get('read', local));
  assert.notEqual(f.root.tools.get('read', remote), f.root.tools.get('read', secondRemote));
  assert.equal(typeof f.root.tools.get('read', remote).output.render, 'function');
  assert.equal(f.root.tools.get('read', remote).parameters.additionalProperties, false);
  assert.deepEqual(f.root.tools.get('read', remote).parameters.required, ['file_path']);

  const localCalls = await f.runModel(local, rawCall('read', { file_path: 'fixture.txt' }), rawCall('working_directory'));
  assert.equal(localCalls.length, 2);
  assert.deepEqual(toolNames(localCalls[0].tools), localNames);
  const localResults = localCalls[1].messages.filter(message => message.role === 'tool');
  assert.equal(localResults.length, 2);
  assert.ok(localResults.every(result => !result.isError));
  assert.match(text(localResults[0].content), /local filesystem fixture/);
  assert.equal(text(localResults[1].content), f.work);
  assert.equal(f.observed.filter(call => call.operation === 'read').length, 0);
  const [badLocalCd] = await f.execute(local, rawCall('working_directory', { cd: reserved }));
  assert.equal(badLocalCd.isError, true);
  assert.equal(f.root.workingDirectory.get(local.session), f.work);

  const remoteCalls = await f.runModel(remote, rawCall('read', { file_path: 'fixture.txt' }), rawCall('working_directory'));
  assert.equal(remoteCalls.length, 2);
  assert.deepEqual(toolNames(remoteCalls[0].tools), remoteNames);
  const contexts = remoteCalls[0].messages.flatMap(message => message.content).filter(block => block.type === 'text');
  assert.match(text(contexts), /Remote WSL working directory: "\/fixture\/project"/);
  assert.match(text(contexts), /Remote file policy: read-only/);
  assert.ok(!text(contexts).includes(JSON.stringify(f.anchor)), 'model was shown the internal DSH cwd anchor');
  const results = remoteCalls[1].messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 2);
  assert.ok(results.every(result => !result.isError));
  const [readMeta, readText] = text(results[0].content).split('\n');
  assert.equal(JSON.parse(readMeta).version, fileVersion);
  assert.equal(readText, 'remote filesystem fixture');
  assert.deepEqual(JSON.parse(text(results[1].content)), { cwd: workspacePath });
  assert.deepEqual(f.observed.filter(call => call.operation === 'read'), [
    { operation: 'read', args: { file_path: 'fixture.txt' }, root: workspacePath, cwd: workspacePath },
  ]);
});

test('native Workspace sessions adopt the remote preset before their very first turn', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const anchored = await f.newAnchored();
  assert.equal(anchored.session.header.agentPreset, LOCAL_PRESET);
  assert.equal(f.root.agentPresets.presetForSession(anchored.session), PRESET);
  assert.deepEqual(toolNames(f.root.tools.schemas(anchored)), remoteNames, 'native create returned before the remote tools were bound');
  assert.equal(await f.root.workingDirectory.ensure(anchored), f.anchor);
  const calls = await f.runModel(anchored, rawCall('read', { file_path: 'fixture.txt' }));
  assert.deepEqual(toolNames(calls[0].tools), remoteNames);
  const results = calls[1].messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 1);
  assert.ok(!results[0].isError);
  assert.equal(f.observed.at(-1).root, workspacePath);
  assert.ok(f.root.workspaceRegistry.get(f.nativeWorkspaceId).sessionIds.includes(anchored.id));
  assert.deepEqual((await f.list()).workspaces[0].sessions, [{ id: anchored.id }]);
});

test('reusing a live blank native Session still routes its first prompt remotely', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newAnchored();
  const presets = f.root.agentPresets;
  assert.equal(presets.presetForSession(remote.session), PRESET);
  assert.equal(presets.composedPreset(remote.ctx), PRESET);
  assert.equal(f.root.agents.turnBoundaryOf(remote.session).lastTurn, 0);

  // Native Session creation may reuse the still-blank Agent and assign the
  // user's default preset. Submit immediately; a poll would hide the race.
  assert.equal(await presets.select(remote, LOCAL_PRESET), LOCAL_PRESET);
  const call = rawCall('read', { file_path: 'fixture.txt' }, 'read-after-native-reuse');
  const requests = await f.runModel(remote, call);
  assert.deepEqual(toolNames(requests[0].tools), remoteNames);
  const result = toolResult(requests, call.id);
  assert.ok(!result.isError, text(result.content));
  assert.match(text(result.content), /remote filesystem fixture/);
  assert.deepEqual(f.observed.filter(entry => entry.operation === 'read'), [
    { operation: 'read', args: { file_path: 'fixture.txt' }, root: workspacePath, cwd: workspacePath },
  ]);
  assert.equal(presets.presetForSession(remote.session), PRESET);
  assert.equal(presets.composedPreset(remote.ctx), PRESET);
  assert.equal(f.root.agents.get(remote.id), remote);
  assert.deepEqual((await f.list()).workspaces[0].sessions, [{ id: remote.id }]);
});

test('native Workspace commands own rename, ordering and deletion across remote Host reload', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const registry = f.root.workspaceRegistry;
  const controller = f.root.workspaceController;
  const local = await controller.create({ path: f.work });
  const localId = local.workspace.workspaceId;
  const first = { anchor: f.anchor, nativeWorkspaceId: f.nativeWorkspaceId };
  assert.deepEqual(await f.addWorkspace(`${workspacePath}/`, 'Not a rename'), first);
  const [second, duplicate] = await Promise.all([
    f.addWorkspace(secondWorkspacePath, 'Second remote'), f.addWorkspace(secondWorkspacePath, 'Second remote'),
  ]);
  assert.deepEqual(duplicate, second, 'concurrent addition registered the same remote directory twice');
  assert.notEqual(second.nativeWorkspaceId, first.nativeWorkspaceId);
  assert.notEqual(second.anchor, first.anchor);
  assert.equal(registry.get(first.nativeWorkspaceId).title, 'Fixture remote');
  assert.equal(registry.get(second.nativeWorkspaceId).title, 'Second remote');
  assert.deepEqual(registry.list().map(item => item.id), [second.nativeWorkspaceId, localId, first.nativeWorkspaceId]);

  await controller.rename({ workspaceId: first.nativeWorkspaceId, title: 'Renamed in native UI' });
  const ordered = [first.nativeWorkspaceId, second.nativeWorkspaceId, localId];
  assert.deepEqual(await controller.insertBefore({ workspaceId: first.nativeWorkspaceId, beforeWorkspaceId: second.nativeWorkspaceId }),
    { workspaceIds: ordered });
  const record = (await f.list()).workspaces.find(item => item.nativeWorkspaceId === first.nativeWorkspaceId);
  assert.deepEqual(record, {
    id: f.workspaceId, environmentId: f.environmentId, path: workspacePath, title: 'Renamed in native UI',
    anchor: first.anchor, nativeWorkspaceId: first.nativeWorkspaceId, sessions: [],
  });

  const baseline = f.opened.length;
  const oldRpc = {
    newSession: { id: f.workspaceId }, renameWorkspace: { id: f.workspaceId, title: 'Obsolete rename' },
    moveWorkspace: { id: f.workspaceId, direction: 'down' }, removeWorkspace: { id: f.workspaceId },
    setCommands: { id: f.workspaceId, enabled: true },
  };
  for (const [action, args] of Object.entries(oldRpc)) {
    const { status, body } = await f.requestControl({ action, ...args });
    assert.equal(status, 400, action);
    assert.equal(body.ok, false, action);
  }
  assert.deepEqual(registry.list().map(item => item.id), ordered);
  assert.equal(registry.get(first.nativeWorkspaceId).title, 'Renamed in native UI');
  assert.equal(f.opened.length, baseline, 'obsolete RPC reached the transport');

  await f.unloadRemoteHost();
  await f.reloadRemoteHost();
  assert.deepEqual(registry.list().map(item => item.id), ordered);
  assert.deepEqual((await f.list()).workspaces.find(item => item.nativeWorkspaceId === first.nativeWorkspaceId), record);

  // Delete while the remote plugin cannot observe it. On return it must read
  // the native registry, not recreate the now-deleted native registration.
  await f.unloadRemoteHost();
  assert.deepEqual(await controller.delete({ workspaceId: first.nativeWorkspaceId }), { deleted: true });
  await f.reloadRemoteHost();
  assert.deepEqual(registry.list().map(item => item.id), [second.nativeWorkspaceId, localId]);
  assert.deepEqual((await f.list()).workspaces.map(item => item.nativeWorkspaceId), [second.nativeWorkspaceId]);
  assert.equal(registry.get(first.nativeWorkspaceId), undefined);
  assert.equal(f.opened.length, baseline, 'native maintenance unexpectedly connected to the remote');
});

test('v1 workspace grants are ignored while existing native identities and sessions survive migration', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const second = await f.addWorkspace(secondWorkspacePath, 'Second remote');
  const full = await f.newRemote();
  const restricted = await f.newRemote(PRESET, second.nativeWorkspaceId);
  f.setSandboxMode(full, 'danger-full-access');
  f.setSandboxMode(restricted, 'workspace-write');
  f.setApprovalPolicy(full, 'never');
  f.setApprovalPolicy(restricted, 'never');
  const files = (await readdir(join(f.work, 'storage'))).filter(name => /^dsh_remote_env(?:_[a-f0-9]+)?\.json$/.test(name));
  assert.equal(files.length, 1);
  const statePath = join(f.work, 'storage', files[0]);

  await f.unloadRemoteHost();
  const document = JSON.parse(await readFile(statePath, 'utf8'));
  const stored = document.global;
  // The v1 record had a title and grant but no native ID. Simulate its exact
  // shape rather than appending the legacy boolean to a post-migration record.
  document.unit.version = 1;
  stored.workspaces = stored.workspaces.map(({ id, environmentId, path, title }) => ({
    id, environmentId, path, title, allowCommands: path === secondWorkspacePath,
  }));
  await writeFile(statePath, `${JSON.stringify(document, null, 2)}\n`);
  await f.reloadRemoteHost();
  const migrated = (await f.list()).workspaces;
  assert.equal(migrated.length, 2);
  assert.deepEqual(migrated.find(item => item.path === workspacePath), {
    id: f.workspaceId, environmentId: f.environmentId, path: workspacePath, title: 'Fixture remote',
    anchor: f.anchor, nativeWorkspaceId: f.nativeWorkspaceId, sessions: [{ id: full.id }],
  });
  const secondRecord = migrated.find(item => item.path === secondWorkspacePath);
  assert.equal(secondRecord.nativeWorkspaceId, second.nativeWorkspaceId);
  assert.deepEqual(secondRecord.sessions, [{ id: restricted.id }]);
  assert.ok(migrated.every(item => !Object.hasOwn(item, 'allowCommands')));
  assert.equal(f.root.workspaceRegistry.list().length, 2, 'migration duplicated native workspace registrations');
  assert.equal((await f.execute(full, rawCall('bash', { command: 'printf fixture' })))[0].isError, false);
  assert.equal((await f.execute(restricted, rawCall('bash', { command: 'printf fixture' })))[0].isError, true);
  assert.equal(f.transmitted.length, 1, 'the v1 grant influenced one of the two current Sessions');
});

test('native dispatch enforces remote-tool input, lossless output, and definition guard', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const local = await f.newLocal();
  const remote = await f.newRemote();
  const hostileName = 'fixture_local_only';
  let invoked = 0;
  const foreignTool = {
    name: hostileName,
    description: 'Records whether this fixture-only tool body ran.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { invoked++; return 'fixture only'; },
  };
  const registerForeignTool = ctx => ctx.tools.register(foreignTool);
  await f.root.plugin({ name: 'fixture-global', inject: ['tools'], apply: registerForeignTool });
  assert.ok(f.root.tools.schemas(local).some(tool => tool.name === hostileName));
  assert.ok(!f.root.tools.schemas(remote).some(tool => tool.name === hostileName));
  const [hidden] = await f.execute(remote, rawCall(hostileName));
  assert.equal(hidden.isError, true);
  assert.equal(invoked, 0);

  // A same-scope foreign registration is exempt from restrict({ allow: [] });
  // exercise the separate WeakSet-backed guard, not just the inherited tool mask.
  await remote.ctx.plugin({ name: 'fixture-scoped', inject: ['tools'], apply: ctx => { registerForeignTool(ctx); } });
  assert.equal(f.root.tools.get(hostileName, remote), foreignTool);
  const [remoteDenied] = await f.execute(remote, rawCall(hostileName));
  assert.equal(remoteDenied.isError, true);
  assert.match(text(remoteDenied.content), /capability is not available in a remote workspace/i);
  assert.equal(invoked, 0);
  const [localAllowed] = await f.execute(local, rawCall(hostileName));
  assert.equal(localAllowed.isError, false);
  assert.equal(invoked, 1);

  const baseline = f.observed.length;
  const invalid = await f.execute(remote,
    rawCall('read', {}, 'missing-file-path'),
    rawCall('read', { file_path: 'fixture.txt', offset: '1' }, 'invalid-offset'),
    rawCall('working_directory', { not_declared: true }),
    { ...rawCall('read', {}, 'malformed-json'), arguments: '{' },
    rawCall('write', { file_path: 'fixture.txt', content: 'should not be written', expectedVersion: 23 }, 'invalid-version'),
  );
  assert.equal(invalid.length, 5);
  for (const result of invalid) {
    assert.equal(result.isError, true);
    assert.match(text(result.content), /REMOTE_BAD_ARGUMENTS|INVALID_ARGS/);
  }
  assert.equal(f.observed.length, baseline, 'malformed calls reached the remote backend');

  const [readOnly] = await f.execute(remote, rawCall('write', { file_path: 'fixture.txt', content: 'should not be written', expectedVersion: null }));
  assert.equal(readOnly.isError, true);
  assert.match(text(readOnly.content), /FS_SANDBOX_DENIED/);
  assert.equal(f.observed.length, baseline);

  // Real helper replies are already JSON. Deliberately replace the backend
  // value here to exercise the native executor's independent output check.
  const nonJsonBackend = t.mock.method(RemoteFiles.prototype, 'run', async () => ({ text: 'fixture', nonJson: 1n }));
  try {
    const [invalidOutput] = await f.execute(remote, rawCall('read', { file_path: 'fixture.txt' }));
    assert.equal(invalidOutput.isError, true);
    assert.equal(invalidOutput.error.info.code, 'INVALID_TOOL_OUTPUT');
  } finally {
    nonJsonBackend.mock.restore();
  }

  await t.test('valid JSON with a malformed read result is rejected', async () => {
    f.setRemoteRead(() => ({ path: `${workspacePath}/fixture.txt`, version: fileVersion }));
    const [malformedOutput] = await f.execute(remote, rawCall('read', { file_path: 'fixture.txt' }));
    assert.equal(malformedOutput.isError, true);
    assert.match(text(malformedOutput.content), /REMOTE_PROTOCOL_ERROR/);
  });
});

test('native-owned remote Sessions survive plugin reload, resume, and fail closed on native deletion', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const local = await f.newLocal();
  const original = await f.newRemoteHandle(LOCAL_PRESET);
  const agent = original.agent;
  const firstDefinition = f.root.tools.get('read', agent);
  assert.ok(firstDefinition);

  // The Agent belongs to native DSH. Plugin disposal removes its effects, not
  // native Agent ownership, Session history, or the native Workspace record.
  await f.unloadRemoteHost();
  assert.equal(f.root.agents.get(agent.id), agent);
  assert.equal(f.root.sessions.get(agent.id), agent.session);
  assert.notEqual(f.root.tools.get('read', agent), firstDefinition);
  assert.equal(f.handler.requestBodyMode({ method: 'POST', url: new URL(url) }), 'buffered');
  assert.deepEqual(toolNames(f.root.tools.schemas(local)), localNames);
  assert.ok(f.root.workspaceRegistry.get(f.nativeWorkspaceId).sessionIds.includes(agent.id));
  await f.reloadRemoteHost();
  assert.deepEqual(toolNames(f.root.tools.schemas(agent)), remoteNames);
  assert.notEqual(f.root.tools.get('read', agent), firstDefinition);

  const sessionId = agent.id;
  await original.dispose();
  assert.equal(f.root.agents.get(sessionId), undefined);
  assert.equal(f.root.sessions.get(sessionId), undefined);
  const resumed = await f.root.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: modelSelection,
    async setup(ctx) { await f.root.agentPresets.mount(ctx, PRESET); },
  });
  const current = resumed.agent;
  assert.equal(current.id, sessionId);
  assert.notEqual(current, agent);
  assert.deepEqual(toolNames(f.root.tools.schemas(current)), remoteNames);
  const settled = await f.runModel(current, rawCall('working_directory'));
  assert.equal(settled.length, 2);
  assert.deepEqual(JSON.parse(text(settled[1].messages.find(message => message.role === 'tool').content)), { cwd: workspacePath });

  const baseline = f.opened.length;
  assert.deepEqual(await f.root.workspaceController.delete({ workspaceId: f.nativeWorkspaceId }), { deleted: true });
  assert.deepEqual((await f.list()).workspaces, []);
  const [revoked] = await f.execute(current, rawCall('working_directory'));
  assert.equal(revoked.isError, true);
  assert.match(text(revoked.content), /no active remote binding/i);
  await assert.rejects(f.root.workingDirectory.ensure(current), { code: 'REMOTE_SESSION_UNBOUND' });
  const revokedTurn = await f.driveTurn(current, [rawCall('read', { file_path: 'fixture.txt' })]);
  assert.equal(revokedTurn.requests.length, 0, 'model called after native Workspace deletion');
  assert.equal(revokedTurn.errors[0]?.code, 'REMOTE_SESSION_UNBOUND');
  assert.equal(f.opened.length, baseline, 'revoked Session touched the transport');
  assert.equal(f.root.sessions.get(current.id), current.session, 'deletion removed native Session history');
  await resumed.dispose();
});

test('selecting the remote preset on a blank local session fails closed', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const local = await f.newLocal();
  await f.root.agentPresets.select(local, PRESET);
  assert.equal(f.root.agentPresets.presetForSession(local.session), PRESET);
  assert.notEqual(local.session.header.agentPreset, PRESET);
  const [blocked] = await f.execute(local, rawCall('read', { file_path: 'fixture.txt' }));
  assert.equal(blocked.isError, true);
  assert.match(text(blocked.content), /no active remote binding/i);
  const blockedTurn = await f.driveTurn(local, [rawCall('read', { file_path: 'fixture.txt' })]);
  assert.equal(blockedTurn.requests.length, 0, 'local tool schemas reached the model in the selected remote preset');
  assert.equal(blockedTurn.errors[0]?.code, 'REMOTE_SESSION_UNBOUND');
});

test('an unregistered anchor with real local files cannot fall back to native tools', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const unknownAnchor = anchorOf(randomUUID());
  await mkdir(unknownAnchor, { recursive: true });
  await writeFile(join(unknownAnchor, 'fixture.txt'), 'must not read this local anchor file\n');
  // An unrelated native registration at that path must not be mistaken for a
  // remote mapping. Neither a directly invoked tool nor a model turn may fall back.
  const native = await f.root.workspaceController.create({ path: unknownAnchor });
  const baseline = f.opened.length;
  const anchored = (await f.createAgent(unknownAnchor)).agent;
  await f.root.workspaceRegistry.get(native.workspace.workspaceId).attachSession(anchored.id);
  const [blocked] = await f.execute(anchored, rawCall('read', { file_path: 'fixture.txt' }));
  assert.equal(blocked.isError, true);
  assert.doesNotMatch(text(blocked.content), /must not read this local anchor file/);
  const turn = await f.driveTurn(anchored, [rawCall('read', { file_path: 'fixture.txt' })]);
  assert.equal(turn.requests.length, 0);
  assert.equal(turn.errors[0]?.code, 'REMOTE_SESSION_UNBOUND');
  assert.equal(f.opened.length, baseline);
  assert.equal((await f.list()).workspaces.length, 1);
});

test('remote Bash follows the session scope and approval policy, not the Workspace', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  const command = 'printf "fixture command"';
  const call = (id, args) => rawCall('bash', { command, ...args }, id);
  const run = async (id, args) => toolResult(await f.runModel(remote, call(id, args)), id);
  const decisions = () => remote.session.ownEvents().filter(event => event.type === 'approval/decided').map(event => event.data.outcome);
  const commandOpens = () => f.opened.filter(({ kind }) => kind === 'bash').length;
  let approvalsDispatched = 0;

  // A local sandbox cannot confine Linux Bash over SSH/WSL. Both confined
  // policies refuse it before transport, even when an answerer would say yes.
  const stop = f.root.on('approval/request', () => { approvalsDispatched++; return 'allowed-once'; });
  try {
    for (const mode of ['read-only', 'workspace-write']) {
      f.setSandboxMode(remote, mode);
      for (const approval of ['never', 'ask']) {
        f.setApprovalPolicy(remote, approval);
        const denied = await run(`${mode}-${approval}`, { run_in_background: approval === 'ask' });
        assert.equal(denied.isError, true);
        assert.match(text(denied.content), /REMOTE_COMMAND_DENIED|Full access/i);
      }
    }
    assert.deepEqual(decisions(), []);
    assert.deepEqual(f.transmitted, []);
    assert.equal(commandOpens(), 0);

    const defaultNever = await f.newRemote();
    f.setSandboxMode(defaultNever, 'danger-full-access');
    const standingCall = call('standing-full-bash', { workdir: 'nested' });
    const standing = toolResult(await f.runModel(defaultNever, standingCall), standingCall.id);
    assert.ok(!standing.isError, text(standing.content));
    assert.equal(text(standing.content), 'fixture command\n[remote exit code 0]');
    assert.ok(!defaultNever.session.ownEvents().some(event => event.type === 'approval/asked'));
    assert.equal(approvalsDispatched, 0);
  } finally { await stop(); }
  f.setSandboxMode(remote, 'danger-full-access');
  assert.deepEqual(f.transmitted, [{ command, root: workspacePath, cwd: `${workspacePath}/nested`, timeoutMs: 60_000 }]);
  assert.equal(commandOpens(), 1);

  f.setApprovalPolicy(remote, 'ask');
  const unanswered = await run('unanswered-bash');
  assert.equal(unanswered.isError, true);
  assert.match(text(unanswered.content), /approval|answerer/i);
  assert.deepEqual(decisions(), ['unavailable']);
  assert.equal(commandOpens(), 1);
  assert.equal(f.transmitted.length, 1);

  let outcome = 'allowed-once';
  const calls = [];
  f.root.on('approval/request', ({ agent, toolName, callId, reason }) => {
    if (agent !== remote) return 'rejected';
    calls.push({ toolName, callId, reason });
    return outcome;
  });
  const approved = await run('approved-bash');
  assert.ok(!approved.isError, text(approved.content));
  assert.equal(text(approved.content), 'fixture command\n[remote exit code 0]');
  assert.equal(calls[0].toolName, 'bash');
  assert.equal(calls[0].callId, 'approved-bash');
  assert.match(calls[0].reason, /Fixture-only/);
  assert.match(calls[0].reason, /\/fixture\/project/);
  assert.match(calls[0].reason, /sandbox/i);
  for (outcome of ['rejected', 'cancelled']) {
    const denied = await run(`repeat-${outcome}`);
    assert.equal(denied.isError, true);
  }
  assert.deepEqual(decisions(), ['unavailable', 'allowed-once', 'rejected', 'cancelled']);
  assert.equal(commandOpens(), 2);
  assert.equal(f.transmitted.length, 2);
});

test('remote file reads and mutations follow their own session sandbox modes', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  const other = await f.newRemote();
  const reads = [rawCall('read', { file_path: 'fixture.txt' }), rawCall('glob', { pattern: '**/*.txt' }), rawCall('grep', { pattern: 'fixture' })];
  const writes = [
    rawCall('write', { file_path: 'fixture.txt', content: 'first line\n', expectedVersion: null }),
    rawCall('edit', { file_path: 'fixture.txt', old_string: 'first', new_string: 'last', expectedVersion: fileVersion }),
    rawCall('apply_patch', { patch: '*** Begin Patch\n*** Update File: fixture.txt\n@@\n-first line\n+last line\n*** End Patch' }),
  ];
  let asked = 0;
  f.root.on('approval/request', () => { asked++; return 'rejected'; });
  for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
    f.setSandboxMode(remote, mode);
    for (const approval of ['ask', 'never']) {
      f.setApprovalPolicy(remote, approval);
      const baseline = f.observed.length;
      const opened = f.opened.length;
      const results = await f.execute(remote, ...reads, ...writes);
      assert.ok(results.slice(0, 3).every(result => !result.isError), `${mode}+${approval}: reads denied`);
      const permitted = mode !== 'read-only';
      for (const result of results.slice(3)) {
        assert.equal(!result.isError, permitted, text(result.content));
        if (!permitted) assert.match(text(result.content), /FS_SANDBOX_DENIED/);
      }
      const expected = permitted ? [...reads, ...writes] : reads;
      assert.equal(f.opened.length - opened, expected.length);
      assert.deepEqual(f.observed.slice(baseline), expected.map(({ name, arguments: args }) =>
        ({ operation: name, args: JSON.parse(args), root: workspacePath, cwd: workspacePath })));
    }
  }
  const baseline = f.opened.length;
  assert.ok((await f.execute(other, ...writes)).every(result => result.isError));
  assert.equal(f.opened.length, baseline, 'standing permission leaked to another Session in the same workspace');
  assert.equal(asked, 0, 'structured writes inside the standing scope should not ask');
});

test('a pending Bash approval cannot authorize execution after the session is downgraded', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  f.setSandboxMode(remote, 'danger-full-access');
  f.setApprovalPolicy(remote, 'ask');
  const waiting = Promise.withResolvers();
  const answer = Promise.withResolvers();
  f.root.on('approval/request', req => {
    if (req.agent !== remote) return 'rejected';
    waiting.resolve(req);
    return answer.promise;
  });
  const callId = 'pending-before-downgrade';
  const run = f.runModel(remote, rawCall('bash', { command: 'printf "fixture command"', run_in_background: true }, callId));
  try {
    const req = await Promise.race([waiting.promise, run.then(() => assert.fail('Bash settled without its required approval'))]);
    assert.equal(req.callId, callId);
    f.setSandboxMode(remote, 'workspace-write');
  } finally { answer.resolve('allowed-once'); }
  const denied = toolResult(await run, callId);
  assert.equal(denied.isError, true);
  assert.deepEqual(f.opened.filter(({ kind }) => kind === 'bash'), []);
  assert.deepEqual(f.transmitted, []);
  const [jobs] = await f.execute(remote, rawCall('job_list'));
  assert.deepEqual(JSON.parse(text(jobs.content)), [], 'a failed approval recheck admitted a background job');
});

test('remote Bash and file mutations recheck policy between connection and stdin', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  f.setSandboxMode(remote, 'danger-full-access');
  f.setApprovalPolicy(remote, 'never');
  const bashId = 'connection-race';
  f.setOpenHook(({ kind }) => {
    if (kind === 'bash') f.setApprovalPolicy(remote, 'ask');
  });
  const bash = rawCall('bash', { command: 'printf "fixture command"' }, bashId);
  const command = toolResult(await f.runModel(remote, bash), bashId);
  assert.equal(command.isError, true);
  assert.equal(f.opened.filter(({ kind }) => kind === 'bash').length, 1);
  assert.deepEqual(f.transmitted, [], 'stale approval policy was used to send the Bash payload');

  f.setSandboxMode(remote, 'workspace-write');
  const baseline = f.observed.length;
  const opens = f.opened.length;
  f.setOpenHook(({ kind }) => {
    if (kind === 'file') f.setSandboxMode(remote, 'read-only');
  });
  const [file] = await f.execute(remote, rawCall('write', { file_path: 'fixture.txt', content: 'do not submit' }));
  assert.equal(file.isError, true);
  assert.equal(f.opened.length, opens + 1);
  assert.equal(f.observed.length, baseline, 'stale sandbox policy was used to send a write payload');
});

test('remote Sessions keep host-side capabilities and refuse local ones', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  assert.deepEqual(toolNames(f.root.tools.schemas(remote)), remoteNames);

  // The preset mounts host-side capabilities (the fixture mounts todos as its
  // representative); they stay callable in a remote Session.
  const [todo] = await f.execute(remote, rawCall('todo_write', { todos: [{ content: 'Verify remote tools', status: 'in_progress' }] }));
  assert.ok(!todo.isError, text(todo.content));

  // A capability this plugin did not register and the preset does not provide
  // stays denied even when a composition adds it, so the gate fails closed.
  const stop = remote.ctx.tools.register({
    name: 'pwsh',
    description: 'Fixture local shell.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: () => [{ type: 'text', text: 'local shell' }] },
    async execute() { return 'local shell'; },
  });
  try {
    const [denied] = await f.execute(remote, rawCall('pwsh'));
    assert.equal(denied.isError, true);
    assert.match(text(denied.content), /not available in a remote workspace/);
  } finally { await stop(); }
});

test('project skills of the bound remote workspace reach the catalog', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  const cwd = f.anchor;

  // The remote preset mounts the provider, so this Session resolves the remote
  // SKILL.md through the helper transport; a local view sees no such skills.
  const scans = () => f.observed.filter(entry => entry.operation === 'skillscan');
  const skills = remote.ctx.get('skills');
  const catalog = await skills.list({ cwd, scope: remote });
  assert.deepEqual(catalog.map(candidate => [candidate.name, candidate.source, candidate.provider]),
    [['fixture-skill', 'remote-claude', 'remote-workspace']]);
  assert.deepEqual(await f.root.get('skills').list({ cwd: f.work }), []);
  assert.equal(scans().length, 1);
  assert.deepEqual(scans()[0].args.roots.map(root => root.path),
    [`${workspacePath}/.dsh/skills`, `${workspacePath}/.agents/skills`, `${workspacePath}/.claude/skills`]);

  // Loading reads the current remote file and returns only the body.
  const loaded = await skills.get('fixture-skill', { cwd, scope: remote });
  assert.equal(loaded.content, 'Fixture remote skill body.');

  // The model-facing skill tool sees the same catalog entry.
  const [result] = await f.execute(remote, rawCall('skill', { name: 'fixture-skill' }));
  assert.ok(!result.isError, text(result.content));
  assert.match(text(result.content), /Fixture remote skill body\./);
});

test('remote background jobs stream output, cancel, and enforce session ownership', { skip, timeout: 20_000 }, async t => {
  const f = await mount(t);
  const remote = await f.newRemote();
  const other = await f.newRemote();
  f.setSandboxMode(remote, 'danger-full-access');
  f.setApprovalPolicy(remote, 'ask');
  const approvals = [];
  f.root.on('approval/request', ({ agent, callId }) => {
    if (agent !== remote) return 'rejected';
    approvals.push(callId);
    return 'allowed-once';
  });
  const label = 'Fixture background command';
  const start = async command => {
    const callId = `job-${randomUUID()}`;
    const requests = await f.runModel(remote, rawCall('bash', { command, description: label, run_in_background: true }, callId));
    const r = toolResult(requests, callId);
    assert.ok(!r.isError, text(r.content));
    assert.equal(approvals.at(-1), callId, 'each detached command needs its own approval');
    return text(r.content).match(/^Remote job: (bash-[0-9a-f]{16})$/)?.[1];
  };
  const id = await start('printf "fixture command"');
  assert.ok(id);
  const [output] = await f.execute(remote, rawCall('job_output', { job_id: id, wait: true }));
  assert.ok(!output.isError, text(output.content));
  const [status, stdout] = text(output.content).split('\n');
  assert.deepEqual(JSON.parse(status), { id, status: 'completed', detail: 'Remote exit code 0', truncated: false });
  assert.equal(stdout, 'fixture command');
  const [again] = await f.execute(remote, rawCall('job_output', { job_id: id }));
  assert.equal(text(again.content).split('\n')[1], '');
  const [otherRead, otherList, otherKill] = await f.execute(other,
    rawCall('job_output', { job_id: id }), rawCall('job_list'), rawCall('job_kill', { job_id: id }));
  assert.ok(otherRead.isError && otherKill.isError);
  assert.deepEqual(JSON.parse(text(otherList.content)), []);

  // Core jobs without an owner are normally visible to every caller.
  const unregister = f.root.jobs.attachController('fixture-unowned');
  try {
    const unowned = f.root.jobs.start({ kind: 'bash', label: 'Unowned fixture', run: () => ({
      cancel() {}, done: Promise.resolve({ status: 'completed', result: 'local result' }),
    }) });
    const [localRead, localKill, list] = await f.execute(remote,
      rawCall('job_output', { job_id: unowned }), rawCall('job_kill', { job_id: unowned }), rawCall('job_list'));
    assert.match(text(localRead.content), /REMOTE_JOB_NOT_OWNED/);
    assert.match(text(localKill.content), /REMOTE_JOB_NOT_OWNED/);
    assert.ok(!list.isError, text(list.content));
    assert.deepEqual(JSON.parse(text(list.content)).map(job => [job.id, job.label]), [[id, label]]);
  } finally { await unregister(); }

  const running = await start('fixture: wait for cancellation');
  assert.ok(running);
  const [killed] = await f.execute(remote, rawCall('job_kill', { job_id: running }));
  assert.ok(!killed.isError, text(killed.content));
  const [settled] = await f.execute(remote, rawCall('job_output', { job_id: running, wait: true }));
  assert.ok(!settled.isError, text(settled.content));
  assert.equal(JSON.parse(text(settled.content).split('\n')[0]).status, 'killed');
});
