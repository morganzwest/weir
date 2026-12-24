// Flow builder copy (prototype build-pages §3, D-143). British English, sentence case, no em dashes.

export const BUILDER_COPY = {
  hintIdle: (mod: string) => `Drag a port to connect · Delete removes · ${mod}Z undo`,
  hintArmed: 'Click an input port to connect · Esc cancels',
  inspectorFooter: (mod: string) =>
    `Select a step to edit it. Shortcuts: ${mod}S save draft, ${mod}Z undo, ${mod}D duplicate, Delete removes.`,
  triggerDelete: 'The trigger can’t be deleted',
  triggerDeleteBody: 'Change it in the inspector instead.',
  deleted: (name: string) => `Deleted “${name}”`,
  /** D-153: a deleted step whose output other steps read. */
  stepDeleted: (name: string) => `Step deleted: ${name}`,
  stepDeletedBody: (count: number, steps: readonly string[]) => {
    const list =
      steps.length === 1
        ? (steps[0] ?? '')
        : `${steps.slice(0, -1).join(', ')} and ${steps[steps.length - 1] ?? ''}`;
    return count === 1
      ? `1 value in ${list} used its output.`
      : `${count} values in ${list} used its output.`;
  },
  showAffected: 'Show affected',
  connectionRemoved: 'Connection removed',
  nothingToUndo: 'Nothing to undo',
  nothingToRedo: 'Nothing to redo',
  arranged: 'Steps arranged',
  arrangedBody: (mod: string) => `Undo with ${mod}Z if you preferred the old layout.`,
  saved: 'Draft saved',
  savedBody: 'Unpublished changes are kept for your workspace. Publish to make them live.',
  savedClean: 'No changes since the last publish.',
  conflictTitle: 'This draft changed elsewhere',
  conflictReload: 'Reload draft',
  conflictKeep: 'Keep editing',
  conflictBody:
    'Someone saved a newer version of this draft. Reload to see it. Your unsaved changes here will be lost.',
  reloaded: 'Draft reloaded',
  leaveWarning: 'You have unsaved changes.',
  leaveTitle: 'Leave without saving?',
  leaveBody: (flow: string) => `Your unsaved changes to ${flow} will be lost.`,
  leaveKeep: 'Keep editing',
  leaveConfirm: 'Leave',
  autoSaved: (flow: string) => `Unsaved changes to ${flow} saved to the draft`,
  // Flow panel (build-pages §3.5) and live traffic (§3.4).
  descriptionLabel: 'Description',
  retries: (n: number) => `${n}, exponential backoff`,
  timeout: (n: number) => `${n.toLocaleString('en-GB')} min`,
  concurrency: (n: number) => `${n.toLocaleString('en-GB')} ${n === 1 ? 'run' : 'runs'}`,
  noIdempotency: 'None',
  editSettings: 'Edit settings',
  runs24h: 'Runs, 24h',
  success: 'Success',
  recentRuns: 'Recent runs',
  noRuns: 'No runs yet. Use Test run to try the draft.',
  hideTraffic: 'Hide live traffic',
  showTraffic: 'Show live traffic',
  // Context menus and the builder clipboard (D-157).
  copied: (n: number) => (n === 1 ? 'Step copied' : `${n} steps copied`),
  cut: (n: number) => (n === 1 ? 'Step cut' : `${n} steps cut`),
  pasted: (n: number) => (n === 1 ? 'Step pasted' : `${n} steps pasted`),
  pasteFull: 'Not enough room for these steps',
  pasteFullBody: (max: number) => `A flow can have up to ${max} steps. Delete some first.`,
  deletedMany: (n: number) => `Deleted ${n} steps`,
  sampleCopied: 'Sample payload copied',
  copyFailed: 'Could not copy to the clipboard',
  usedBySelected: (n: number) =>
    n === 1 ? '1 later step uses this step' : `${n} later steps use this step`,
} as const;
