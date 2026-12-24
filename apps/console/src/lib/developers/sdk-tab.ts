// Developers > SDK tab (prototype gov-pages.md §3.5, D-202): copy, and which flow "A flow in code"
// shows. Pure, so the page and the unit test agree.

export { SDK_INSTALL } from './sdk';

export const SDK_COPY_TAB = {
  install: {
    title: 'Install',
    description: 'TypeScript, Node.js 20 or later',
    body: 'Flows written in code and flows built on the canvas are the same versioned definition. Flows in code are read-only in v1: build and publish on the canvas.',
    clientTitle: 'Call the HTTP API',
    clientNote:
      'The client retries rate limits and turns problem details into typed errors. Keep the API key on your server.',
  },
  flow: {
    title: 'A flow in code',
    canvas: 'See it on the canvas',
    body: 'Generated from the canvas with the SDK, the same as the Code view of any flow. Its toDefinition() returns the same definition again.',
    noFlow: 'Create a flow to see it here as TypeScript',
  },
} as const;

/** The trigger the prototype's sample uses (the maintenance flow, `guest.issue.report`). */
const PREFERRED_TRIGGER = 'guest.issue.report';

/**
 * The flow to show: the active one triggered by `guest.issue.report` (the prototype's sample),
 * else the most recently updated active flow, else the most recently updated one.
 */
export function pickSdkSampleFlow<
  T extends { status: string; trigger: { name: string }; updatedAt: string },
>(flows: readonly T[]): T | null {
  const newest = [...flows].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  const active = newest.filter((flow) => flow.status === 'active');
  return (
    active.find((flow) => flow.trigger.name === PREFERRED_TRIGGER) ?? active[0] ?? newest[0] ?? null
  );
}
