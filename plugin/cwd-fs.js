import { isAnchorPath, isCoordinate, REMOTE_SERVICE, RemoteError } from './lib/coordinates.js';

export const name = 'remote-directory-adapter';

/** Only the stock working-directory plugin resolves fs in this realm. */
export function apply(ctx) {
  const hasCoordinate = path => Boolean(ctx.get(REMOTE_SERVICE)?.hasCoordinate(path));
  const coords = new WeakSet();
  const native = () => {
    const provider = ctx.root.get('fs');
    if (!provider) throw new Error('Native filesystem service is unavailable');
    return provider;
  };
  const absent = () => new RemoteError('REMOTE_SESSION_UNBOUND', 'This remote session no longer has an available workspace.');
  ctx.provide('fs', {
    async resolve(path, options = {}) {
      // Anchor workspaces are real local directories used only for grouping;
      // the authoritative check is the remote binding behind the path. A path
      // shaped like an anchor must still fail closed after its workspace is
      // removed instead of falling through to the local filesystem.
      const shaped = value => isCoordinate(value) || isAnchorPath(value) || ctx.get(REMOTE_SERVICE)?.isAnchor(value);
      if (!shaped(path) && !shaped(options.cwd)) return native().resolve(path, options);
      options.signal?.throwIfAborted();
      // Native set/restore supplies the current cwd. A stock `cd` must not
      // move a session between native and remote coordinates (or between IDs).
      if ((options.cwd !== undefined && path !== options.cwd) || !hasCoordinate(path)) throw absent();
      const target = Object.freeze({ displayPath: path, targetKey: `dsh-remote:${path}` });
      coords.add(target);
      return target;
    },
    async stat(target, signal) {
      if (!coords.has(target)) return native().stat(target, signal);
      signal?.throwIfAborted();
      if (!hasCoordinate(target.displayPath)) throw absent();
      return { type: 'directory', size: 0 };
    },
    processPath(target) {
      return coords.has(target) ? target.displayPath : native().processPath(target);
    },
  });
}
