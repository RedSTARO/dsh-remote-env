import { posix } from 'node:path';

// Remote skill discovery. The remote helper lists the candidate files under
// each root and returns their head; this module decides which files are skills
// and builds the provider shapes `ctx.skills` expects. The rules mirror the
// stock local provider: a `<name>/SKILL.md` bundle or a flat `<name>.md`, YAML
// frontmatter with `name` and `description`, and the two invocation flags.
export const REMOTE_SKILL_PROVIDER = 'remote-workspace';

// Root priority within this provider. Project roots keep the stock local
// provider's ranks; `.claude/skills` is a compatibility root below them.
export const REMOTE_SKILL_ROOTS = Object.freeze([
  Object.freeze({ segment: '.dsh/skills', source: 'remote-dsh', rank: 100 }),
  Object.freeze({ segment: '.agents/skills', source: 'remote-agents', rank: 200 }),
  Object.freeze({ segment: '.claude/skills', source: 'remote-claude', rank: 300 }),
]);

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_BYTES = 128;
const MAX_DESCRIPTION_BYTES = 4096;
const MAX_WHEN_TO_USE_BYTES = 4096;

/** Scan roots for one remote workspace root, in provider priority order. */
export function skillScanRoots(workspace) {
  return REMOTE_SKILL_ROOTS.map(root => ({ path: posix.join(workspace, root.segment), source: root.source, rank: root.rank }));
}

function normalizeEol(text) {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

function unquoteDouble(value) {
  const body = value.slice(1, -1);
  try {
    return JSON.parse(`"${body.replaceAll('"', '\\"')}"`);
  } catch {
    return body.replace(/\\(["\\/nrt])/g, (_, escape) => ({ n: '\n', r: '\r', t: '\t' }[escape] ?? escape));
  }
}

function unquoteSingle(value) {
  return value.slice(1, -1).replaceAll("''", "'");
}

function plainValue(value) {
  // A YAML comment needs preceding whitespace; keep '#' inside values.
  const text = value.replace(/\s+#.*$/u, '').trim();
  return text;
}

function scalarValue(value) {
  const text = value.trim();
  if (text === '') return '';
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) return unquoteDouble(text);
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return unquoteSingle(text);
  return plainValue(text);
}

function blockScalar(lines, header) {
  const folded = header.startsWith('>');
  const kept = header.endsWith('-') ? lines : lines;
  const trimmed = kept.map(line => line.replace(/^[ ]+/u, ''));
  while (trimmed.length > 0 && trimmed.at(-1).trim() === '') trimmed.pop();
  if (folded) {
    let out = '';
    for (const line of trimmed) {
      if (line === '') out += '\n';
      else out += (out.endsWith('\n') || out === '' ? '' : ' ') + line;
    }
    return out;
  }
  return trimmed.join('\n');
}

/**
 * Parse the YAML frontmatter subset skills use. Throws on a line this provider
 * cannot read so the candidate is skipped instead of silently mis-described.
 */
export function parseFrontmatter(raw) {
  if (typeof raw !== 'string') return undefined;
  const text = normalizeEol(raw);
  if (!text.startsWith('---\n')) return undefined;
  const end = text.indexOf('\n---', 4);
  if (end < 0) return undefined;
  const rest = text.slice(end + 4);
  if (rest !== '' && !rest.startsWith('\n')) return undefined;
  const block = text.slice(4, end);
  const data = {};
  const lines = block.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^[ \t]/u.test(line)) continue; // continuation of an ignored nested value
    const match = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/u.exec(line);
    if (!match) throw new Error(`unsupported frontmatter line: ${line.slice(0, 60)}`);
    const [, key, inline = ''] = match;
    const value = inline.trim();
    if (/^[>|][+-]?$/u.test(value)) {
      const collected = [];
      while (index + 1 < lines.length && (lines[index + 1].trim() === '' || /^[ \t]/u.test(lines[index + 1]))) {
        index += 1;
        collected.push(lines[index]);
      }
      data[key] = blockScalar(collected, value);
      continue;
    }
    data[key] = scalarValue(inline);
  }
  return { data, body: rest.replace(/^\n/u, '') };
}

function stringField(data, key, maxBytes) {
  const value = data[key];
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (Buffer.byteLength(value) > maxBytes) return undefined;
  return value;
}

function frontmatterBoolean(data, key) {
  if (!Object.hasOwn(data, key)) return undefined;
  const value = data[key];
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true': case 'yes': case 'on': return true;
      case 'false': case 'no': case 'off': return false;
      default: break;
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`);
}

function invocationPolicy(data) {
  for (const [legacy, canonical] of [['disableModelInvocation', 'disable-model-invocation'], ['modelInvocable', 'disable-model-invocation'], ['userInvocable', 'user-invocable']]) {
    if (Object.hasOwn(data, legacy)) throw new Error(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`);
  }
  return {
    modelInvocable: frontmatterBoolean(data, 'disable-model-invocation') !== true,
    userInvocable: frontmatterBoolean(data, 'user-invocable') !== false,
  };
}

function directoryOf(path) {
  return path.endsWith('/SKILL.md') ? path.slice(0, -'/SKILL.md'.length) : posix.dirname(path);
}

/** Build one provider candidate from a scan entry, or undefined when the file is not a skill. */
export function remoteSkillCandidate(entry, provider) {
  let parsed;
  try { parsed = parseFrontmatter(entry.head); }
  catch { return undefined; }
  if (parsed === undefined) return undefined;
  const name = stringField(parsed.data, 'name', MAX_NAME_BYTES);
  const description = stringField(parsed.data, 'description', MAX_DESCRIPTION_BYTES);
  if (name === undefined || description === undefined || !SKILL_NAME.test(name)) return undefined;
  const whenToUse = stringField(parsed.data, 'whenToUse', MAX_WHEN_TO_USE_BYTES);
  let invocation;
  try { invocation = invocationPolicy(parsed.data); }
  catch { return undefined; }
  const directory = directoryOf(entry.path);
  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    invocation,
    provider,
    source: entry.source,
    rank: entry.rank,
    locator: { path: entry.path, directory, workspaceId: entry.workspaceId },
    resourceBase: { kind: 'directory', path: directory },
    path: entry.path,
  };
}

/** Load the definition for one candidate from the full file text. */
export function remoteSkillDefinition(candidate, text) {
  const parsed = parseFrontmatter(text);
  if (parsed === undefined) return undefined;
  const name = stringField(parsed.data, 'name', MAX_NAME_BYTES);
  if (name !== candidate.name) return undefined;
  const description = stringField(parsed.data, 'description', MAX_DESCRIPTION_BYTES);
  if (description === undefined) return undefined;
  const whenToUse = stringField(parsed.data, 'whenToUse', MAX_WHEN_TO_USE_BYTES);
  let invocation;
  try { invocation = invocationPolicy(parsed.data); }
  catch { return undefined; }
  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    invocation,
    source: candidate.source,
    provider: candidate.provider,
    resourceBase: candidate.resourceBase,
    path: candidate.path,
    content: parsed.body.trim(),
  };
}
