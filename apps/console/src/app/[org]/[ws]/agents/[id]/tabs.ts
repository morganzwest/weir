// Agent page tabs (prototype agents-pages §2). The Playground (T3.10, FR-46) shows only for agents
// that subscribe to `guest.message.received`, and is then the default tab. Tests (D-287) sit
// between Access and knowledge and Activity. Kept out of the client view so the server page can
// read the list.

const AGENT_TABS = ['playground', 'config', 'access', 'tests', 'activity', 'history'] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

export const AGENT_TAB_LABELS: Record<AgentTab, string> = {
  playground: 'Playground',
  config: 'Configuration',
  access: 'Access and knowledge',
  tests: 'Tests',
  activity: 'Activity',
  history: 'History',
};

/** The event the Playground publishes (D-124). */
const PLAYGROUND_EVENT = 'guest.message.received';

export function hasPlayground(subscribes: readonly string[]): boolean {
  return subscribes.includes(PLAYGROUND_EVENT);
}

/** The tabs shown for an agent, in order. */
export function visibleAgentTabs(playground: boolean): readonly AgentTab[] {
  return playground ? AGENT_TABS : AGENT_TABS.filter((tab) => tab !== 'playground');
}

/** The tab shown without `?tab=`: the Playground when it is shown, else Configuration. */
export function defaultAgentTab(playground: boolean): AgentTab {
  return playground ? 'playground' : 'config';
}

/** `?tab=` value if it is shown, else the default tab. */
export function agentTab(value: string | undefined, playground = false): AgentTab {
  const tabs = visibleAgentTabs(playground);
  return (tabs as readonly string[]).includes(value ?? '')
    ? (value as AgentTab)
    : defaultAgentTab(playground);
}

// D-261: History (versions, compare, restore) follows Activity on both pages.

// D-256: a Jev's page. Rules first and by default; the Playground last, when it listens to guest
// messages.
const JEV_TABS = ['rules', 'access', 'subscriptions', 'activity', 'history', 'playground'] as const;
export type JevTab = (typeof JEV_TABS)[number];

export const JEV_TAB_LABELS: Record<JevTab, string> = {
  rules: 'Rules',
  access: 'Access',
  subscriptions: 'Subscriptions',
  activity: 'Activity',
  history: 'History',
  playground: 'Playground',
};

/** The tabs shown for a Jev, in order. */
export function visibleJevTabs(playground: boolean): readonly JevTab[] {
  return playground ? JEV_TABS : JEV_TABS.filter((tab) => tab !== 'playground');
}

/** `?tab=` value if it is shown, else Rules. */
export function jevTab(value: string | undefined, playground = false): JevTab {
  return (visibleJevTabs(playground) as readonly string[]).includes(value ?? '')
    ? (value as JevTab)
    : 'rules';
}
