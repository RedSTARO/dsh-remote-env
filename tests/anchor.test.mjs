import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { anchorOf, anchoredWorkspaceId, anchorRoot } from '../plugin/lib/coordinates.js';

const workspaceId = '00000000-0000-4000-8000-000000000000';

test('anchor directories are stable, reversible and confined to the plugin root', () => {
  const anchor = anchorOf(workspaceId);
  assert.equal(anchor, join(anchorRoot(), workspaceId));
  assert.equal(anchoredWorkspaceId(anchor), workspaceId);
  // A path outside the root, an escaped traversal, or a non-identity segment
  // must never resolve to a remote workspace.
  assert.equal(anchoredWorkspaceId(join(anchorRoot(), '..', workspaceId)), undefined);
  assert.equal(anchoredWorkspaceId(join(anchorRoot(), 'not-an-identity')), undefined);
  assert.equal(anchoredWorkspaceId('/tmp/annotated'), undefined);
  assert.equal(anchoredWorkspaceId(undefined), undefined);
  assert.throws(() => anchorOf('../escape'), TypeError);
  assert.throws(() => anchorOf('not-an-identity'), TypeError);
});
