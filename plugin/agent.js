import { RemoteError } from './lib/coordinates.js';

const string = description => ({ type: 'string', description });
const required = description => ({ ...string(description), required: true });
const integer = description => ({ type: 'integer', description });
const boolean = description => ({ type: 'boolean', description });
const file_path = required('Linux path relative to the workspace, or an absolute path inside it.');
const path = string('Search directory inside the workspace. Defaults to the workspace root.');
const expectedVersion = string('Compare against the opaque version from read or a previous write.');
const jobId = required('Job ID returned by bash.');

function text(value) { return [{ type: 'text', text: value }]; }
function asJson(_args, value) { return text(JSON.stringify(value)); }

// These definitions are registered as plain JSON Schemas. DSH does not wrap
// their bodies in defineTool's validator, so use the same schema for admission.
function matches(schema, value) {
  if (schema.oneOf) return schema.oneOf.filter(option => matches(option, value)).length === 1;
  if (schema.type === 'null') return value === null;
  if (schema.type === 'integer') return Number.isSafeInteger(value);
  return typeof value === schema.type;
}

function checkArguments(schema, args) {
  if (!args || Object.getPrototypeOf(args) !== Object.prototype) {
    throw new RemoteError('REMOTE_BAD_ARGUMENTS', 'Expected a JSON object.');
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw new RemoteError('REMOTE_BAD_ARGUMENTS', `Missing required argument: ${key}.`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new RemoteError('REMOTE_BAD_ARGUMENTS', 'An undeclared tool argument was supplied.');
    if (!matches(schema.properties[key], value)) throw new RemoteError('REMOTE_BAD_ARGUMENTS', `Invalid type for argument: ${key}.`);
  }
}

function renderRead(_args, result) {
  const { text: content, ...meta } = result;
  return text(`${JSON.stringify(meta)}\n${content}`);
}
function renderShell(_args, result) {
  if (result.jobId) return text(`Remote job: ${result.jobId}`);
  const { stdout, stderr, exitCode, signal, timedOut, truncated } = result;
  const status = timedOut ? 'timed out' : signal ? `signal ${signal}` : `exit code ${exitCode}`;
  return text(`${stdout}${stderr ? `${stdout && !stdout.endsWith('\n') ? '\n' : ''}[stderr]\n${stderr}` : ''}\n[remote ${status}${truncated ? '; output tail retained' : ''}]`);
}

export function registerRemoteTools(ctx, remote, hostTools = []) {
  // Restriction and tools must share the exact Agent scope. A restriction in
  // a preset ancestor would hide its own tools when the Agent views them.
  // Preset plugins register into the global layer, so keep exactly the
  // host-side capabilities this Session resolves to and mask everything else.
  ctx.tools.restrict({ allow: hostTools });
  ctx.jobs.attachController('dsh-remote-env');
  // The stock assembly hook tests the native session coordinate. Request-time
  // refresh uses these scoped providers instead of presenting that coordinate.
  ctx.systemPrompt.context({
    name: 'working-directory:current', order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'),
    required: true, interpolate: false, text: ({ agent }) => remote.describe(agent),
  });
  ctx.systemPrompt.context({
    name: 'sandbox:policy', order: ctx.systemPrompt.getContextOrder('SANDBOX_POLICY'),
    interpolate: false, text: ({ agent }) => remote.describePolicy(agent),
  });
  ctx.systemPrompt.section({
    name: 'dsh-remote-env:tools', order: 100, interpolate: false,
    text: 'This is a remote Linux workspace. File, search and Bash tools run on the remote machine; skills, todos, plan mode, questions, web access, goals, schedules and present run on the DSH host. If the connection drops during a mutation, inspect the remote state before trying it again.',
  });

  function add({ name, description, parameters, execute, render = asJson, timeoutMs = 40_000 }) {
    const properties = {};
    const required = [];
    for (const [key, { required: needed, ...schema }] of Object.entries(parameters)) {
      properties[key] = schema;
      if (needed) required.push(key);
    }
    const schema = { type: 'object', properties, required, additionalProperties: false };
    const definition = {
      name, description, timeoutMs, parameters: schema,
      output: { schema: {}, render },
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        remote.assertAgent(exec.agent);
        try {
          checkArguments(schema, args);
          return await execute(args, exec);
        } catch (error) {
          const code = typeof error?.code === 'string' ? `[${error.code}] ` : '';
          const partial = Array.isArray(error?.details?.applied) && error.details.applied.length
            ? ` Applied before failure: ${JSON.stringify(error.details.applied).slice(0, 3000)}.` : '';
          if (!code && !partial) throw error;
          throw new Error(`${code}${String(error.message ?? error).slice(0, 1000)}${partial}`, { cause: error });
        }
      },
    };
    const stop = remote.allowTool(definition);
    ctx.effect(() => stop, `mark admitted tool ${name}`);
    ctx.tools.register(definition);
  }

  function file(name, description, parameters, render) {
    add({ name, description, parameters, render, execute: (args, exec) => remote.file(exec.agent, name, args, exec.signal) });
  }
  file('read', 'Read a page of a UTF-8 file in the remote workspace. Returns line ranges and a version for guarded edits.', {
    file_path, offset: integer('First line (1-based). Defaults to 1.'), limit: integer('Maximum lines, up to 2000. Defaults to 200.'),
  }, renderRead);
  file('write', 'Create or replace a UTF-8 file in the remote workspace. Parent directory must exist.', {
    file_path, content: required('Full file contents.'), expectedVersion: { oneOf: [expectedVersion, { type: 'null', description: 'Require the file not to exist.' }] },
  });
  file('edit', 'Replace literal text in a remote UTF-8 file. Without replace_all, the match must be unique.', {
    file_path, old_string: required('Exact old text.'), new_string: required('Replacement text (may be empty).'),
    replace_all: boolean('Replace every occurrence. Defaults to false.'), expectedVersion,
  });
  file('apply_patch', 'Apply a Begin Patch / End Patch block to remote files. Changes publish per file, not as one transaction.', {
    patch: required('Patch containing Add File, Update File or Delete File sections.'),
  });
  file('glob', 'Find paths by glob in the remote workspace, without following symbolic links.', {
    pattern: required('Glob such as **/*.ts.'), path,
  });
  file('grep', 'Search UTF-8 files for a regular expression in the remote workspace. Results include paths and line numbers.', {
    pattern: required('Regular expression.'), path, include: string('Optional file glob such as *.ts.'),
  });
  add({ name: 'working_directory', description: 'Read the remote workspace root. Use bash workdir to run in a subdirectory.', parameters: {},
    execute: (_args, exec) => ({ cwd: remote.assertAgent(exec.agent).workspace.path }),
  });
  add({ name: 'bash', description: 'Run Bash under the remote account, without a remote sandbox. Requires this session’s Full access and follows its approval policy. Returns stdout, stderr and exit status, or a DSH job ID.',
    parameters: {
      command: required('Bash command.'), description: string('Brief description for the job list.'),
      workdir: string('Starting directory inside the workspace. Defaults to the workspace root.'),
      timeout_ms: integer('Maximum remote runtime, 1–600000 ms. Defaults to 60000.'),
      run_in_background: boolean('Return a job ID immediately for later collection.'),
    }, execute: (args, exec) => remote.shell(exec, args), render: renderShell, timeoutMs: 630_000,
  });
  function requireOwnedJob(id, owner) {
    // The core registry also admits unowned jobs. Do not lift that access
    // into a remote session, which should never control a local job.
    if (ctx.jobs.get(id, owner).owner !== owner) {
      throw new RemoteError('REMOTE_JOB_NOT_OWNED', 'This job does not belong to the remote session.');
    }
  }
  add({ name: 'job_list', description: 'List background jobs owned by this session.', parameters: {},
    execute: (_args, exec) => ctx.jobs.list(exec.agent.id).filter(job => job.owner === exec.agent.id).slice(-50)
      .map(({ id, status, label, detail, startedAt }) => ({ id, status, label, detail: detail ?? null, startedAt })),
  });
  add({ name: 'job_output', description: 'Read new output and status for one background job. Optionally wait for it to finish.',
    parameters: { job_id: jobId, wait: boolean('Wait up to 20 seconds before returning output.') },
    async execute(args, exec) {
      requireOwnedJob(args.job_id, exec.agent.id);
      if (args.wait) await ctx.jobs.wait(args.job_id, 20_000, exec.agent.id, exec.signal);
      const { job, chunks, lossy, result } = ctx.jobs.read(args.job_id, exec.agent.id);
      let stdout = '', stderr = '';
      for (const chunk of chunks) {
        if (chunk.channel === 'stderr') stderr += chunk.text;
        else if (chunk.channel !== 'log') stdout += chunk.text;
      }
      return { id: job.id, status: job.status, detail: job.detail ?? null, stdout: stdout.slice(-16000), stderr: stderr.slice(-16000),
        truncated: lossy || stdout.length > 16000 || stderr.length > 16000, ...(result !== undefined ? { result } : {}) };
    },
    render(_args, value) {
      const { stdout, stderr, ...status } = value;
      return text(`${JSON.stringify(status)}\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`);
    },
  });
  add({ name: 'job_kill', description: 'Request cancellation of a background job owned by this session.', parameters: { job_id: jobId },
    execute(args, exec) {
      requireOwnedJob(args.job_id, exec.agent.id);
      return { status: ctx.jobs.kill(args.job_id, exec.agent.id) };
    },
  });
}
