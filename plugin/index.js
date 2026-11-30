import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { registerRemoteTools } from './agent.js';
import { RemoteController, problem } from './lib/controller.js';
import { anchorRoot, PRESET, REMOTE_SERVICE, RemoteError } from './lib/coordinates.js';
import { RemoteFiles } from './lib/files.js';
import { RemoteSkills } from './lib/remote-skills.js';
import { stateSpec } from './lib/state.js';
import { RemoteTerminals } from './lib/terminal.js';
import { Transport } from './lib/transport.js';

export const name = 'dsh-remote-env';
export const inject = ['connection', 'storageDomain', 'workspaceRegistry', 'agents', 'agentPresets', 'sessions', 'sandboxPolicy', 'approval', 'tools', 'jobs'];

// Keep in step with the preset in cordis.patch.yml. No host-local file or
// shell capability may become callable just because the composition added it.
const HOST_TOOLS = new Set([
  'skill', 'todo_write', 'ask_user_question', 'web_search', 'web_fetch', 'present', 'exit_plan_mode',
  'create_goal', 'get_goal', 'update_goal',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
]);

export async function apply(ctx) {
  const profile = ctx.get('profileContext')?.name ?? process.env.DSH_PROFILE;
  const unit = typeof profile === 'string' && profile
    ? `dsh_remote_env_${createHash('sha256').update(profile).digest('hex').slice(0, 24)}`
    : 'dsh_remote_env';
  const root = anchorRoot();
  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const domain = await ctx.storageDomain.open(stateSpec(unit));
  const approvedDefinitions = new WeakSet();
  const presetOf = agent => ctx.agentPresets.presetForSession(agent.session);
  const composedPreset = agent => ctx.agentPresets.composedPreset(agent.ctx);
  let controller;
  let remoteSkills;
  try {
    const transport = new Transport();
    const files = new RemoteFiles(transport);
    controller = new RemoteController({
      domain, registry: ctx.workspaceRegistry, anchorRoot: canonicalRoot, transport, files,
      terminals: new RemoteTerminals(transport), jobs: ctx.jobs,
      sessionApi: {
        getAgent: id => ctx.agents.get(id),
        isRemotePreset: agent => presetOf(agent) === PRESET || composedPreset(agent) === PRESET,
        hasRemotePreset: agent => presetOf(agent) === PRESET && composedPreset(agent) === PRESET,
      },
      policy: {
        mode: agent => ctx.sandboxPolicy.resolve({ session: agent.session }).mode,
        approval: session => ctx.approval.overrideOf(session) ?? ctx.approval.config?.policy ?? 'ask',
        ask: (exec, reason) => ctx.approval.request({
          agent: exec.agent, toolName: exec.name, callId: exec.callId, signal: exec.signal, reason,
        }),
      },
    });
    remoteSkills = new RemoteSkills({ controller, files });
  } catch (error) {
    await domain.close();
    throw error;
  }
  ctx.effect(() => () => controller.dispose(), 'remote-env lifetime');
  const remote = {
    assertAgent: agent => controller.assertAgent(agent),
    describe: agent => controller.describe(agent),
    describePolicy: agent => controller.describePolicy(agent),
    async file(agent, operation, args, signal) {
      const result = await controller.file(agent, operation, args, signal);
      if (operation === 'write' || operation === 'edit' || operation === 'apply_patch') remoteSkills.changed();
      return result;
    },
    shell: (...args) => controller.shell(...args),
    allowTool(definition) {
      approvedDefinitions.add(definition);
      return () => approvedDefinitions.delete(definition);
    },
  };
  ctx.provide(REMOTE_SERVICE, {
    isAnchor: cwd => controller.anchorIdentity(cwd) !== undefined,
    hasCoordinate: cwd => controller.hasCoordinate(cwd),
    preview: {
      isRemote: scope => controller.isPreviewScope(scope),
      open: scope => controller.openPreview(scope),
    },
    skills: {
      list: options => remoteSkills.list(options),
      get: (candidate, options) => remoteSkills.get(candidate, options),
      onMutation: invalidate => remoteSkills.onMutation(invalidate),
    },
  });

  ctx.tools.guard(exec => controller.guard(exec, () =>
    HOST_TOOLS.has(exec.name) || approvedDefinitions.has(ctx.tools.get(exec.name, exec.agent, exec.toolSet))));
  const agents = new Map();
  ctx.effect(() => async () => {
    await Promise.allSettled([...agents.values()].map(fiber => fiber.dispose()));
    agents.clear();
  }, 'remote-env scoped-tool lifetime');
  async function bind(agent) {
    if (agents.has(agent)) return;
    try { controller.assertAgent(agent); }
    catch { return; }
    const visible = new Set(ctx.tools.schemas(agent).map(tool => tool.name));
    const hostTools = [...HOST_TOOLS].filter(name => visible.has(name));
    const fiber = agent.ctx.plugin({
      name: 'remote-workspace-tools', inject: ['tools', 'systemPrompt', 'jobs'],
      apply: scope => registerRemoteTools(scope, remote, hostTools),
    });
    agents.set(agent, fiber);
    try { await fiber; }
    catch (error) { agents.delete(agent); await fiber.dispose(); throw error; }
  }
  async function accept(agent, signal) {
    const header = agent.session.header;
    const workspace = header.origin !== 'subagent' && header.parentSession === undefined
      ? controller.workspaceForAnchor(header.cwd) : undefined;
    if (workspace) {
      const alreadyBound = controller.hasBinding(header.id);
      if (presetOf(agent) !== PRESET || composedPreset(agent) !== PRESET) {
        await ctx.agentPresets.select(agent, PRESET);
      }
      if (!alreadyBound) {
        if (!await ctx.sessions.flush(agent.session)) throw new Error('Could not persist the remote Session preset.');
        await controller.adopt(header.id, workspace.id, signal);
      }
    }
    await bind(agent);
  }
  const acceptSafely = (agent, signal) => accept(agent, signal).catch(error => {
    ctx.logger.warn(`Remote workspace session handling failed for ${agent.id}: ${error?.message ?? error}`);
  });

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (controller.isRemoteAgent(agent)) {
      controller.assertAgent(agent);
      if (!agents.has(agent)) throw new RemoteError('REMOTE_SESSION_UNBOUND', 'Remote workspace tools are unavailable. Reopen the workspace session.', 409);
    }
    return next();
  });
  ctx.on('domain/changed', ({ domain: name, table, key, operation }) => {
    if (name !== 'workspace' || table !== 'workspaces' || operation !== 'deleted') return;
    void controller.nativeWorkspaceDeleted(key).catch(error => {
      if (!controller.signal.aborted) ctx.logger.warn(`Could not clean up a deleted remote workspace: ${error?.message ?? error}`);
    });
  });
  const migrated = controller.reconcileWorkspaces((workspace, error) => {
    ctx.logger.warn(`Remote workspace ${workspace.id} could not be reconciled: ${error?.message ?? error}`);
  });
  // The creation event is serial: await adoption before an initial turn can
  // use the newly published session. History stays readable if binding fails.
  ctx.on('agent/created', async ({ agent, signal }) => { await migrated; await acceptSafely(agent, signal); });
  ctx.on('agent/disposed', ({ agent }) => { agents.delete(agent); });
  // The stock workspace can reuse a still-blank live Session under its default
  // preset. Restore the anchor's preset under the Agent's maintenance boundary
  // so an incoming first prompt waits for the remote composition.
  ctx.on('agent-preset/selected', (sessionId, preset) => {
    if (preset === PRESET) return;
    const agent = ctx.agents.get(sessionId);
    if (!agents.has(agent) || !controller.workspaceForAnchor(agent.session.header.cwd)) return;
    try { void agent.runMaintenance(signal => acceptSafely(agent, signal)); }
    catch (error) { ctx.logger.warn(`Remote workspace preset could not be restored: ${error?.message ?? error}`); }
  });
  await migrated;
  for (const agent of ctx.agents.list()) await acceptSafely(agent);

  // This exact route is reached only through DSH Connection's owner admission.
  ctx.connection.fetch.register({
    path: '/api/dsh-remote-env/control',
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: request => route(controller, request, ctx.logger),
  });
}

const MAX_BODY = 128 * 1024;
const noCache = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
function reply(value, status = 200) { return Response.json(value, { status, headers: noCache }); }
function refusal(code, message, status) { return reply({ ok: false, error: { code, message } }, status); }

async function route(controller, request, logger) {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return refusal('REMOTE_CONTENT_TYPE', 'Expected application/json.', 415);
  }
  if (!request.body) return refusal('REMOTE_BAD_REQUEST', 'A JSON request body is required.', 400);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        void reader.cancel().catch(() => {});
        return refusal('REMOTE_REQUEST_TOO_LARGE', 'Request body is too large.', 413);
      }
      chunks.push(value);
    }
  } catch (error) {
    const { code, message, status } = problem(error);
    return refusal(code, message, status);
  } finally { reader.releaseLock(); }
  let input;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { return refusal('REMOTE_BAD_REQUEST', 'Request is not valid UTF-8 JSON.', 400); }
  try {
    return reply({ ok: true, value: await controller.handle(input, request.signal) });
  } catch (error) {
    const { code, message, status } = problem(error);
    if (status === 500) logger.error('Remote workspaces: control action failed', error);
    return refusal(code, message, status);
  }
}
