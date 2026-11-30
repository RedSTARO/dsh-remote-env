import { canonicalPath, IDENTIFIER, SESSION_KEY } from './coordinates.js';
import { validateEnvironment } from './transport.js';

export const LIMITS = Object.freeze({ environments: 48, workspaces: 128, sessions: 2048 });
const EMPTY_STATE = { environments: [], workspaces: [], sessions: [] };
export const plain = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
export const titleOkay = value => typeof value === 'string' && value === value.trim() && value.length > 0 && value.length <= 100 && !/[\u0000-\u001f\u007f]/u.test(value);

function assert(condition, field) {
  if (!condition) throw new TypeError(`Invalid remote workspace record: ${field}`);
}

export function parseState(value) {
  assert(plain(value), 'state');
  for (const [key, limit] of Object.entries(LIMITS)) assert(Array.isArray(value[key]) && value[key].length <= limit, key);
  const ids = new Set();
  const environmentIds = new Set();
  const workspaceIds = new Set();
  const nativeIds = new Set();
  const paths = new Set();
  const environments = value.environments.map(env => {
    assert(plain(env) && typeof env.id === 'string' && IDENTIFIER.test(env.id) && !ids.has(env.id) && titleOkay(env.label), 'environment identity');
    const { id, label, ...connection } = env;
    ids.add(id);
    environmentIds.add(id);
    return { ...validateEnvironment(connection), id, label };
  });
  const workspaces = value.workspaces.map(workspace => {
    assert(plain(workspace), 'workspace');
    const { id, environmentId, path, title, nativeWorkspaceId } = workspace;
    const pathKey = JSON.stringify([environmentId, path]);
    assert(typeof id === 'string' && IDENTIFIER.test(id) && !ids.has(id) && environmentIds.has(environmentId)
      && canonicalPath(path) && titleOkay(title) && !paths.has(pathKey), 'workspace identity');
    assert(nativeWorkspaceId === undefined || (typeof nativeWorkspaceId === 'string'
      && IDENTIFIER.test(nativeWorkspaceId) && !nativeIds.has(nativeWorkspaceId)), 'native workspace identity');
    ids.add(id);
    workspaceIds.add(id);
    paths.add(pathKey);
    if (nativeWorkspaceId !== undefined) nativeIds.add(nativeWorkspaceId);
    // Older records contain a per-workspace command grant. It is not a session
    // permission and is deliberately not copied into the new record.
    return { id, environmentId, path, title, ...(nativeWorkspaceId === undefined ? {} : { nativeWorkspaceId }) };
  });
  const sessions = value.sessions.map(session => {
    assert(plain(session), 'session');
    const { id, workspaceId, ready } = session;
    // A bound Session keeps the identity DSH created it with. Sessions this
    // plugin creates use `remote-env-<uuid>`; Sessions started natively in an
    // anchor workspace keep the Host's own id and are adopted under it.
    assert(typeof id === 'string' && SESSION_KEY.test(id) && !ids.has(id) && workspaceIds.has(workspaceId)
      && typeof ready === 'boolean', 'session binding');
    ids.add(id);
    return { id, workspaceId, ready };
  });
  return { environments, workspaces, sessions };
}

// Match Storage Domain's parse/safeParse validation interface for the one
// opaque document, and use the same validator for in-memory mutations.
const schema = {
  parse: parseState,
  safeParse(value) {
    try { return { success: true, data: parseState(value) }; }
    catch (error) { return { success: false, error }; }
  },
};

export function stateSpec(name) {
  return { name, version: 1, global: { schema, initial: EMPTY_STATE }, tables: {} };
}
