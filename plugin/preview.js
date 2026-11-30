import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { problem } from './lib/controller.js';
import { isAnchorPath, remoteMarked, REMOTE_SERVICE } from './lib/coordinates.js';
import { REMOTE_TEXT_BYTES, REMOTE_TEXT_PAGE_BYTES } from './lib/files.js';

export const name = 'dsh-remote-env-preview';
export const inject = ['dshRemoteEnvNativeWorkspaceFiles'];

export async function apply(ctx) {
  // A linked bundle lives outside the app's node_modules. Resolve the shared
  // protocol from the launcher's installation, not from the user's project.
  const install = ctx.get('profileContext')?.installAnchor
    ?? (process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, 'package.json') : undefined);
  if (install === undefined) throw new Error('The DSH installation anchor is unavailable.');
  const protocol = createRequire(install).resolve('@deepseek-ai/dsh-typert-protocol');
  const { TypertRemoteService, RemoteError } = await import(pathToFileURL(protocol).href);
  const native = ctx.dshRemoteEnvNativeWorkspaceFiles;
  const preview = () => ctx.get(REMOTE_SERVICE)?.preview;

  // The active stock row still owns the generated descriptors and Session
  // lookup. Only its receiver is isolated; Gateway resolves this receiver.
  class PreviewFiles extends TypertRemoteService {
    constructor() { super(ctx, 'workspaceFiles'); }

    async read(scope, path, range, signal) {
      const service = select(this.ctx, 'read', scope);
      if (!service) return native().read(scope, path, range, signal);
      validatePath(path);
      const offset = range.offset ?? 1;
      const limit = range.limit ?? 5000;
      if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
        throw new RemoteError('gateway/bad-request', 'Expected a positive line offset and a page limit of 1–5000 lines.', {});
      }
      const page = await invoke(path, () => service.open(scope).read(path, offset, limit, signal));
      if (page.lineTruncated) throw tooLarge(path, REMOTE_TEXT_PAGE_BYTES);
      const { text, startLine, endLine, truncated } = page;
      return { ...metadata(page), offset, text: text.endsWith('\n') ? text.slice(0, -1) : text,
        lines: endLine - startLine + 1, eof: !truncated };
    }

    async stat(scope, path, signal) {
      const service = select(this.ctx, 'stat', scope);
      if (!service) return native().stat(scope, path, signal);
      validatePath(path);
      const info = await invoke(path, () => service.open(scope).stat(path, signal));
      if (info.kind !== 'file') throw wrongKind(path, info.kind);
      return metadata(info);
    }

    async readBytes(scope, path, options, signal) {
      if (!select(this.ctx, 'readBytes', scope)) return native().readBytes(scope, path, options, signal);
      throw unsupported('Binary previews are not available for remote workspaces.');
    }

    async list(scope, path, signal) {
      if (!select(this.ctx, 'list', scope)) return native().list(scope, path, signal);
      throw unsupported('The built-in file tree is not available for remote workspaces.');
    }

    async search(scope, request, signal) {
      if (!select(this.ctx, 'search', scope)) return native().search(scope, request, signal);
      throw new RemoteError('workspace-file/search-failed', 'The built-in file search is not available for remote workspaces.', {});
    }

    async *changes(scope, path, signal) {
      if (!select(this.ctx, 'changes', scope)) {
        yield* native().changes(scope, path, signal);
        return;
      }
      // The normal file resource falls back to a one-shot stat. Reload still
      // rereads the text. Do not watch the local anchor or poll SSH/WSL.
      throw new RemoteError('workspace-file/watch-unsupported', 'Remote changes are not watched. Use Reload to reread the file.', { path });
    }
  }

  function select(call, action, scope) {
    const service = preview();
    if (!service) {
      // If the transport plugin is unloaded, preserve native file previews;
      // still reject reserved subjects rather than reading in a different world.
      if (isAnchorPath(scope.workspaceRoot) || remoteMarked({ id: scope.sessionId, cwd: scope.workspaceRoot })) {
        throw unsupported('The remote workspace plugin is not active.');
      }
      return undefined;
    }
    if (!service.isRemote(scope)) return undefined;
    const peer = call.invocation?.peer;
    if (peer && peer.principal.kind !== 'owner') {
      throw new RemoteError('remote-access/denied', 'Only the DSH owner can preview remote workspace files.', { action: `workspaceFiles/${action}`, reason: 'no-allow' });
    }
    return service;
  }

  function validatePath(path) {
    if (typeof path !== 'string' || !path || !path.isWellFormed() || path.includes('\0') || path.includes('\\')
      || path.startsWith('//') || /^[a-z]:\//iu.test(path) || Buffer.byteLength(path) > 4096) {
      throw new RemoteError('gateway/bad-request', 'Expected a Linux file path in the remote workspace.', {});
    }
  }

  function metadata(result) {
    return { absolutePath: result.path, version: result.version, bytes: result.size };
  }

  function unsupported(message) {
    return new RemoteError('dsh-remote-env/preview-unavailable', message, {});
  }

  function wrongKind(path, kind) {
    return new RemoteError('workspace-file/not-regular-file', 'The remote target is not a regular file.', { path, kind });
  }

  function tooLarge(path, limit) {
    return new RemoteError('workspace-file/too-large', 'The remote text exceeds the preview size limit.', { path, limit });
  }

  async function invoke(path, run) {
    try { return await run(); }
    catch (error) {
      switch (error?.code) {
        case 'FS_ENOENT':
          throw new RemoteError('workspace-file/not-found', 'The remote file does not exist.', { path });
        case 'FS_OUTSIDE_WORKSPACE':
          throw new RemoteError('workspace-file/outside-workspace', 'The file is outside this remote workspace.', { path });
        case 'FS_SYMLINK': throw wrongKind(path, 'symlink');
        case 'FS_NOT_REGULAR_FILE': case 'FS_ENOTDIR': throw wrongKind(path, 'other');
        case 'FS_NOT_UTF8':
          throw new RemoteError('workspace-file/not-text', 'The remote file is not UTF-8 text.', { path });
        case 'FS_TOO_LARGE': throw tooLarge(path, REMOTE_TEXT_BYTES);
        case 'FS_INVALID_ARGUMENT': case 'REMOTE_BAD_REQUEST':
          throw new RemoteError('gateway/bad-request', problem(error).message, {});
        default: throw unsupported(problem(error).message);
      }
    }
  }

  new PreviewFiles();
}
