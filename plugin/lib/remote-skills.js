import { REMOTE_SKILL_PROVIDER, remoteSkillCandidate, remoteSkillDefinition, skillScanRoots } from './skill-files.js';

// Remote skill provider: lists the bound workspace's project skill roots over
// the same short-lived helper every other remote file operation uses, so a
// remote SKILL.md reaches the model catalog without any local mount or sync.
export class RemoteSkills {
  #invalidators = new Set();

  constructor({ controller, files }) {
    this.controller = controller;
    this.files = files;
  }

  /**
   * Observe every remote file mutation so the registry re-collects the catalog.
   * @param {() => void} invalidate provider-scoped invalidation callback
   * @returns {() => void} disposer
   */
  onMutation(invalidate) {
    this.#invalidators.add(invalidate);
    return () => this.#invalidators.delete(invalidate);
  }

  /** Invalidate the catalog after a remote write, edit, or patch. */
  changed() {
    for (const invalidate of this.#invalidators) {
      try { invalidate(); } catch { /* the registry invalidates on its own terms */ }
    }
  }

  async list({ cwd, signal } = {}) {
    const route = typeof cwd === 'string' ? this.controller.routeForAnchor(cwd) : undefined;
    if (route === undefined) return { candidates: [], complete: true };
    const { workspace, environment } = route;
    const result = await this.files.run(environment, 'skillscan', { roots: skillScanRoots(workspace.path) },
      { root: workspace.path, cwd: workspace.path, signal });
    const candidates = [];
    for (const entry of result.skills) {
      const candidate = remoteSkillCandidate({ ...entry, workspaceId: workspace.id }, REMOTE_SKILL_PROVIDER);
      if (candidate !== undefined) candidates.push(candidate);
    }
    return { candidates, complete: result.complete };
  }

  async get(candidate, { signal } = {}) {
    const locator = candidate?.locator;
    if (locator === undefined || typeof locator.path !== 'string') return undefined;
    const route = this.controller.routeForWorkspace(locator.workspaceId);
    if (route === undefined) return undefined;
    const { workspace, environment } = route;
    // Skills are small; follow the read page a bounded number of times so a
    // long body is never silently truncated.
    let text = '';
    let offset = 1;
    for (let page = 0; page < 4; page += 1) {
      const result = await this.files.run(environment, 'read', { file_path: locator.path, offset, limit: 2000 },
        { root: workspace.path, cwd: workspace.path, signal });
      text += result.text;
      if (!result.truncated || result.endLine < offset) break;
      offset = result.endLine + 1;
    }
    return remoteSkillDefinition(candidate, text);
  }
}
