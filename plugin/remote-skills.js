import { REMOTE_SERVICE } from './lib/coordinates.js';
import { REMOTE_SKILL_PROVIDER } from './lib/skill-files.js';

// Preset child: register the bound remote workspace's project skills with
// `ctx.skills`. Mounted inside the remote preset, so the registration lands in
// that preset's layer and never affects a local Session.
export const name = 'dsh-remote-env-remote-skills';
export const inject = ['skills', REMOTE_SERVICE];

export function apply(ctx) {
  const remote = ctx[REMOTE_SERVICE];
  if (remote?.skills === undefined) return;
  let invalidate = () => {};
  ctx.skills.registerProvider(control => {
    invalidate = control.invalidate;
    return {
      name: REMOTE_SKILL_PROVIDER,
      list: options => remote.skills.list(options),
      get: (candidate, options) => remote.skills.get(candidate, options),
    };
  });
  // Writes through this plugin's remote file tools change the catalog.
  ctx.effect(() => remote.skills.onMutation(() => invalidate()), 'dsh-remote-env skill invalidation');
}
