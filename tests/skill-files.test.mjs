import assert from 'node:assert/strict';
import test from 'node:test';
import { remoteSkillCandidate, remoteSkillDefinition, skillScanRoots, parseFrontmatter, REMOTE_SKILL_ROOTS } from '../plugin/lib/skill-files.js';

const provider = 'remote-workspace';
const bundleHead = [
  '---',
  'name: emby-rename',
  'description: "追番全流程：在 AniBT 找番和字幕组；下载完成后按 Emby 可刮削的命名整理。Use when the user asks to subscribe/follow an anime."',
  'argument-hint: "[sub <番名或 bgmId> [字幕组]] | [收件箱下的子路径 / URL …] [--run]"',
  '---',
  '',
  'Body line one.',
].join('\n');

const candidate = (overrides = {}) => remoteSkillCandidate({
  path: '/repo/.claude/skills/emby-rename/SKILL.md',
  source: 'remote-claude',
  rank: 300,
  head: bundleHead,
  workspaceId: 'workspace-1',
  ...overrides,
}, provider);

test('scan roots keep the DSH project conventions first and the Claude root last', () => {
  assert.deepEqual(skillScanRoots('/repo'), [
    { path: '/repo/.dsh/skills', source: 'remote-dsh', rank: 100 },
    { path: '/repo/.agents/skills', source: 'remote-agents', rank: 200 },
    { path: '/repo/.claude/skills', source: 'remote-claude', rank: 300 },
  ]);
  assert.equal(REMOTE_SKILL_ROOTS.length, 3);
  assert.deepEqual(skillScanRoots('/'), [
    { path: '/.dsh/skills', source: 'remote-dsh', rank: 100 },
    { path: '/.agents/skills', source: 'remote-agents', rank: 200 },
    { path: '/.claude/skills', source: 'remote-claude', rank: 300 },
  ]);
});

test('a Claude-style bundle yields a candidate with the full description', () => {
  const result = candidate();
  assert.equal(result.name, 'emby-rename');
  assert.match(result.description, /^追番全流程/);
  assert.match(result.description, /Use when the user asks to subscribe/);
  assert.deepEqual(result.invocation, { modelInvocable: true, userInvocable: true });
  assert.equal(result.provider, provider);
  assert.equal(result.source, 'remote-claude');
  assert.equal(result.rank, 300);
  assert.equal(result.path, '/repo/.claude/skills/emby-rename/SKILL.md');
  assert.deepEqual(result.locator, {
    path: '/repo/.claude/skills/emby-rename/SKILL.md',
    directory: '/repo/.claude/skills/emby-rename',
    workspaceId: 'workspace-1',
  });
  assert.deepEqual(result.resourceBase, { kind: 'directory', path: '/repo/.claude/skills/emby-rename' });
});

test('a flat skill file locates its containing root', () => {
  const result = candidate({ path: '/repo/.agents/skills/flat-skill.md', head: '---\nname: flat-skill\ndescription: Flat skill.\n---\nbody\n' });
  assert.equal(result.name, 'flat-skill');
  assert.equal(result.locator.directory, '/repo/.agents/skills');
});

test('missing frontmatter, bad names and unknown shapes are skipped', () => {
  assert.equal(candidate({ head: '# just markdown\n' }), undefined);
  assert.equal(candidate({ head: '---\nname: Emby_Rename\ndescription: bad name\n---\n' }), undefined);
  assert.equal(candidate({ head: '---\nname: no-description\n---\n' }), undefined);
  assert.equal(candidate({ head: '---\ndescription: no name\n---\n' }), undefined);
  assert.equal(candidate({ head: '---\nname: broken\n  stray: indented\n' }), undefined);
});

test('invocation flags follow the stock provider rules', () => {
  assert.deepEqual(candidate({ head: '---\nname: a-skill\ndescription: A.\ndisable-model-invocation: true\n---\n' }).invocation,
    { modelInvocable: false, userInvocable: true });
  assert.deepEqual(candidate({ head: '---\nname: a-skill\ndescription: A.\nuser-invocable: "no"\n---\n' }).invocation,
    { modelInvocable: true, userInvocable: false });
  assert.equal(candidate({ head: '---\nname: a-skill\ndescription: A.\nuser-invocable: maybe\n---\n' }), undefined);
  assert.equal(candidate({ head: '---\nname: a-skill\ndescription: A.\nuserInvocable: true\n---\n' }), undefined);
});

test('block scalars and whenToUse are parsed', () => {
  const head = [
    '---',
    'name: folded-skill',
    'description: >',
    '  First paragraph is folded',
    '  onto one line.',
    'whenToUse: |',
    '  Use it when',
    '  two lines matter.',
    '---',
    'Body.',
  ].join('\n');
  const result = candidate({ head });
  assert.equal(result.description, 'First paragraph is folded onto one line.');
  assert.equal(result.whenToUse, 'Use it when\ntwo lines matter.');
});

test('CRLF frontmatter parses like LF', () => {
  const result = candidate({ head: '---\r\nname: crlf-skill\r\ndescription: Windows checkout.\r\n---\r\nbody\r\n' });
  assert.equal(result.name, 'crlf-skill');
  assert.equal(result.description, 'Windows checkout.');
});

test('loading returns the trimmed body and rejects a renamed file', () => {
  const entry = candidate();
  const loaded = remoteSkillDefinition(entry, `${bundleHead}\nMore body.\n`);
  assert.equal(loaded.content, 'Body line one.\nMore body.');
  assert.equal(loaded.path, entry.path);
  assert.equal(loaded.provider, provider);
  assert.equal(remoteSkillDefinition(entry, '---\nname: other-skill\ndescription: Other.\n---\nbody\n'), undefined);
  assert.equal(remoteSkillDefinition(entry, '# no frontmatter\n'), undefined);
});

test('frontmatter parsing reports an unreadable line instead of guessing', () => {
  assert.deepEqual(parseFrontmatter('---\nname: x\ndescription: y\n---\nbody').data, { name: 'x', description: 'y' });
  assert.equal(parseFrontmatter('not frontmatter'), undefined);
  assert.equal(parseFrontmatter('---\nname: x\ndescription: y\n'), undefined);
  assert.throws(() => parseFrontmatter('---\nname: x\nnot a mapping\n---\n'), Error);
});
