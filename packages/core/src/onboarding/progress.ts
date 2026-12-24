// Setup guide progress (R4, D-210): pure. Each step's "done" comes from real state (facts read by
// setup.ts), never from clicks; "skipped" is the member's own choice and stops counting once the
// step is done. Optional steps never block completion.

/** The guide's steps in order (packages/db `SETUP_STEP_VALUES` checks the stored ones). */
export const SETUP_STEP_KEYS = [
  'provider',
  'knowledge',
  'systems',
  'contract',
  'agent',
  'flow',
  'try',
  'team',
] as const;
export type SetupStepKey = (typeof SETUP_STEP_KEYS)[number];

/** Steps a person may leave undone for good: the guide still counts as finished. */
export const OPTIONAL_SETUP_STEPS: ReadonlySet<SetupStepKey> = new Set(['systems', 'team']);

/** What exists, one fact per step (setup.ts). */
export type SetupFacts = Record<SetupStepKey, boolean>;

export interface SetupPreferences {
  welcomeSeen: boolean;
  guideHidden: boolean;
  skipped: readonly SetupStepKey[];
}

export const NO_SETUP_PREFERENCES: SetupPreferences = {
  welcomeSeen: false,
  guideHidden: false,
  skipped: [],
};

export type SetupStepState = 'done' | 'skipped' | 'ready';

export interface SetupStepProgress {
  key: SetupStepKey;
  optional: boolean;
  state: SetupStepState;
}

export interface SetupProgress {
  steps: SetupStepProgress[];
  /** Steps done, optional ones included ("N of 8 done"). */
  done: number;
  total: number;
  /** Every required step is done: the Overview card goes away by itself. */
  complete: boolean;
  /** The first step neither done nor skipped, else the first one not done, else null. */
  next: SetupStepKey | null;
  welcomeSeen: boolean;
  guideHidden: boolean;
}

export function deriveSetupProgress(facts: SetupFacts, prefs: SetupPreferences): SetupProgress {
  const skipped = new Set(prefs.skipped);
  const steps = SETUP_STEP_KEYS.map(
    (key): SetupStepProgress => ({
      key,
      optional: OPTIONAL_SETUP_STEPS.has(key),
      state: facts[key] ? 'done' : skipped.has(key) ? 'skipped' : 'ready',
    }),
  );
  const done = steps.filter((s) => s.state === 'done').length;
  const complete = steps.every((s) => s.optional || s.state === 'done');
  const next =
    steps.find((s) => s.state === 'ready')?.key ??
    steps.find((s) => s.state !== 'done')?.key ??
    null;
  return {
    steps,
    done,
    total: steps.length,
    complete,
    next,
    welcomeSeen: prefs.welcomeSeen,
    guideHidden: prefs.guideHidden,
  };
}

/** Parses stored skipped steps, dropping anything unknown (the column check also guards it). */
export function parseSkippedSteps(values: readonly string[]): SetupStepKey[] {
  return SETUP_STEP_KEYS.filter((key) => values.includes(key));
}
