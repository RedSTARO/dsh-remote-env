import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../plugin/', import.meta.url);
const get = file => readFileSync(new URL(file, root), 'utf8');
const pkg = JSON.parse(get('package.json'));
assert.equal(pkg.name, '@local/dsh-remote-env');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
assert.equal(pkg.type, 'module');
assert.equal(pkg.dsh.client.platform, 'web');
assert.equal(pkg.dsh.client.immediately, true);
const patch = get(pkg.dsh.bundle.patch);
assert.match(patch, /name: '@local\/dsh-remote-env'\s*$/m);
assert.match(patch, /id: preset-dsh-remote-env\s*$/m);
assert.match(patch, /isolate:\s+fs: dsh-remote-env-cwd/);
// Remote Sessions keep the stock preset's host-side capabilities: skills,
// todos, plans, compaction, questions, web, goals, schedules and present.
for (const child of ['dsh-persona', 'dsh-agent-instructions', 'dsh-time-context', 'dsh-tool-todo',
  'dsh-tool-schedule', 'dsh-skill-filesystem', 'dsh-tool-skill', 'dsh-command-goal', 'dsh-tool-goal',
  'dsh-plan-mode', 'dsh-compaction-basic', 'dsh-command-compact', 'dsh-compaction-tool-result-pruner',
  'dsh-tool-ask-user', 'dsh-tool-web', 'dsh-tool-present']) {
  assert.match(patch, new RegExp(`name: '@deepseek-ai/${child}'`), `${child} belongs to the remote preset`);
}
// The capabilities this plugin replaces stay out, along with host-local ones
// this preset does not adopt.
for (const replaced of ['dsh-tool-bash', 'dsh-tool-pwsh', 'dsh-tool-fs', 'dsh-tool-jobs',
  'dsh-tool-subagent', 'dsh-tool-workflow', 'dsh-tool-office', 'dsh-plugin-manager/tools']) {
  assert.doesNotMatch(patch, new RegExp(`name: '@deepseek-ai/${replaced}`), `${replaced} must not be in the remote preset`);
}
// The execution gate allowlist names the same host-side capabilities.
const hostTools = get('index.js').match(/const HOST_TOOLS = new Set\(\[([\s\S]*?)\]\)/)?.[1];
assert.ok(hostTools, 'HOST_TOOLS is declared');
for (const tool of ['skill', 'todo_write', 'ask_user_question', 'web_search', 'web_fetch', 'present', 'exit_plan_mode']) {
  assert.ok(hostTools.includes(`'${tool}'`), `HOST_TOOLS admits ${tool}`);
}
// Project skills of the bound remote workspace come from this bundle's own
// provider, mounted inside the remote preset.
assert.equal(pkg.exports['./remote-skills'], './remote-skills.js');
assert.match(patch, /name: '@local\/dsh-remote-env\/remote-skills'\s*$/m);
assert.match(get('remote-skills.js'), /registerProvider\(/);
assert.match(get('lib/skill-files.js'), /'\.dsh\/skills'/);
assert.match(get('lib/skill-files.js'), /'\.agents\/skills'/);
assert.match(get('lib/skill-files.js'), /'\.claude\/skills'/);
const client = get(pkg.exports['./client']);
assert.match(client, /\bid: '@local\/dsh-remote-env'/);
// The stock sidebar, Hero and reusable picker own adoption and navigation.
for (const owner of ['sidebar.workspaces', 'conversation.hero.workspace', 'workspace.picker']) {
  assert.ok(client.includes(`'${owner}.directoryFlow'`), `missing native directory flow: ${owner}`);
  assert.ok(!client.includes(`'${owner}'`), `replaced native workspace surface: ${owner}`);
}
assert.match(client, /priority: -2/);
assert.match(client, /whenAccess\('workspace\/create'/);
assert.match(client, /picked\(result\.anchor\)/);
assert.match(client, /target: 'workspace'/);
assert.match(client, /conversation\.input\.dock/);
assert.match(client, /sidebar\.session\.row\.leading/);
assert.match(client, /\.activate\(REMOTE_TARGET\)/);
assert.doesNotMatch(client, /sidebar\.(?:footer\.action|panellist)|register\('main'|setCommands|allowCommands/);
// The two columns style the existing tree, not a replacement workspace seat.
assert.match(client, /register\('shell\.overlay',.*RemoteWorkspaceSidebarStyles\);/);
assert.match(client, /\[data-slot="sidebar\.workspaces"\] \[data-sidebar-list-area\]/);
for (const key of ['hostSource', 'remoteSource', 'openTerminal', 'permissionHint', 'localWorkspaces', 'remoteWorkspaces', 'remoteWorkspaceBadge']) {
  assert.equal((client.match(new RegExp(`\\b${key}:`, 'g')) ?? []).length, 2, `bilingual ${key} copy`);
}

for (const prefix of ['./', './cwd-fs/', './preview-native/', './preview/']) {
  for (const locale of ['en', 'zh']) {
    const { meta } = JSON.parse(get(pkg.exports[`${prefix}locale/*.json`].replace('*', locale)));
    assert.ok(meta.title && meta.description, `${prefix}${locale} display metadata`);
  }
  const iconPath = pkg.exports[`${prefix}icon`];
  assert.ok(iconPath, `${prefix} exported icon`);
  assert.ok(statSync(new URL(iconPath, root)).size < 256 * 1024);
  const icon = get(iconPath);
  assert.match(icon, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(icon.trim(), /<\/svg>$/);
  assert.doesNotMatch(icon, /<(?:script|foreignObject)\b/i);
}

const library = readdirSync(new URL('lib/', root));
const sources = ['index.js', 'agent.js', 'cwd-fs.js', 'preview-native.js', 'preview.js', 'remote-skills.js', 'client.js',
  ...library.filter(file => file.endsWith('.js')).map(file => `lib/${file}`)];
for (const file of sources) {
  const result = spawnSync(process.execPath, ['--check', fileURLToPath(new URL(file, root))], { stdio: 'inherit' });
  assert.equal(result.status, 0, `${file}: invalid JavaScript`);
}
for (const file of ['command.py', 'files.py', 'terminal.py']) assert.ok(get(`lib/${file}`).trim().length > 100);
await import(new URL('index.js', root));
await import(new URL('cwd-fs.js', root));
console.log(`Checked ${sources.length} JavaScript modules, manifest, patch and bilingual display resources.`);
