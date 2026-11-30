import { homedir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';

export const PRESET = 'dsh-remote-env';
export const REMOTE_SERVICE = 'dshRemoteEnv';
export const IDENTIFIER = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SESSION_ID = /^remote-env-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

// One empty, plugin-owned local directory per remote workspace. DSH groups a
// Session by the native directory recorded in its header, so a real directory
// is the only seam that lets a remote workspace appear in the stock sidebar,
// picker and session grouping. The remote path never leaves the registry.
export function anchorRoot() {
  return join(homedir(), '.dsh-remote-env', 'workspaces');
}

export function anchorOf(workspaceId) {
  if (!IDENTIFIER.test(workspaceId)) throw new TypeError('Invalid remote workspace identity');
  return join(anchorRoot(), workspaceId);
}

/** Read the workspace identity a path anchors, or undefined outside the root. */
export function anchoredWorkspaceId(path, root = anchorRoot()) {
  if (typeof path !== 'string' || path.length === 0) return undefined;
  const spelling = value => process.platform === 'win32' ? value.replaceAll('/', '\\').toLowerCase() : value;
  if (spelling(dirname(path)) !== spelling(root)) return undefined;
  const id = spelling(basename(path));
  return IDENTIFIER.test(id) ? id : undefined;
}

/** True for a path shaped like an anchor, whether or not it still exists. */
export function isAnchorPath(path) {
  return anchoredWorkspaceId(path) !== undefined;
}

// The stock Session format requires a native absolute path. Never create this
// reserved, non-directory coordinate; the remote path lives in the registry.
export function coordinate(id, platform = process.platform) {
  if (!SESSION_ID.test(id)) throw new TypeError('Invalid remote session identity');
  return platform === 'win32' ? `C:\\<dsh-remote-env>\\${id}` : `/dev/null/dsh-remote-env/${id}`;
}


export function isCoordinate(path, platform = process.platform) {
  if (typeof path !== 'string') return false;
  if (platform === 'win32') return /(?:^|[\\/])<dsh-remote-env>(?:[\\/]|$)/i.test(path);
  const anchor = '/dev/null/dsh-remote-env';
  const normalized = posix.normalize(path);
  return path === anchor || path.startsWith(`${anchor}/`) || normalized === anchor || normalized.startsWith(`${anchor}/`);
}

export function remoteMarked(header) {
  return header != null && (header.agentPreset === PRESET || SESSION_ID.test(header.id) || isCoordinate(header.cwd));
}

export class RemoteError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'RemoteError';
    this.code = code;
    this.status = status;
  }
}

export function signals(...items) {
  const present = items.filter(Boolean);
  return present.length === 1 ? present[0] : AbortSignal.any(present);
}

export function canonicalPath(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.includes('\0')
    && !path.startsWith('//') && (path === '/' || (!path.endsWith('/') && posix.normalize(path) === path))
    && Buffer.byteLength(path) <= 4096;
}
