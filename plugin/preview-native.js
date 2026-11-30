export const name = 'dsh-remote-env-preview-native';
export const inject = ['workspaceFiles'];

// This row shares the stock Host row's isolated workspaceFiles realm. Keep
// that receiver (including its local fs and watches) in its own context.
export function apply(ctx) {
  ctx.provide('dshRemoteEnvNativeWorkspaceFiles', () => ctx.workspaceFiles);
}
