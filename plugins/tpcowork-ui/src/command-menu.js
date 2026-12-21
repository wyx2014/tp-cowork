/**
 * Canonical command `name`s kept in the composer `+` / `/` command menu.
 * Matches `InputTriggerCandidate.name` (locale-independent) rather than translated labels:
 * - Add section: file, goal, plan, expert-team, task-skills, connectors (drops feedback)
 * - Commands section: compact only (drops permission, model, export, call, pet, chat, balance, and unlisted commands)
 * Host commands stay registered so composer pickers, natural-language call handling, and header feedback stay intact.
 */
export const COMPOSER_COMMAND_ALLOWLIST = new Set([
  'file',
  'goal',
  'plan',
  'expert-team',
  'task-skills',
  'connectors',
  'compact',
]);

/**
 * Filter `/` command trigger candidates to the product allowlist while preserving order and row metadata.
 * @param _session - session projection (unused).
 * @param candidates - command rows produced by `CommandUiRuntime.candidates()` (sectioned or ranked).
 * @returns allowlisted candidates in original order.
 */
export function presentComposerCommandCandidates(_session, candidates) {
  if (!Array.isArray(candidates)) return candidates;
  return candidates.filter(row => row != null && typeof row.name === 'string' && COMPOSER_COMMAND_ALLOWLIST.has(row.name));
}

/**
 * Register the command-menu presenter on `ctx.inputTriggers` when available.
 * Older harnesses or contexts lacking `inputTriggers.registerPresenter` skip cleanly; Cordis disposes
 * the presenter automatically when the plugin or `inputTriggers` service unloads.
 * @param ctx - client plugin context.
 */
export function installComposerCommandMenuFilter(ctx) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['inputTriggers'], scope => {
    if (typeof scope?.inputTriggers?.registerPresenter !== 'function') return;
    scope.effect(
      () => scope.inputTriggers.registerPresenter('/', 'command', presentComposerCommandCandidates),
      'tpcowork: composer command menu filter',
    );
  });
}
