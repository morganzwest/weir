// Command palette model (T6.5, FR-123, prototype shell-core.md §3.8, D-147): the actions a
// role may run, the workspace search results as entries, and the URL intents that the target page
// acts on once (`?send=1` opens Send event, `?new=1` the create dialog, `?verify=1` runs ledger
// verification, `?invite=1` the invite dialog). Pure: shared by the palette and unit tests.

/** What the signed-in member may do, computed on the server with can() (SPEC §2.1). */
export interface PaletteAbilities {
  sendEvents: boolean;
  writeFlows: boolean;
  writeAgents: boolean;
  readLedger: boolean;
  manageMembers: boolean;
}

export const NO_PALETTE_ABILITIES: PaletteAbilities = {
  sendEvents: false,
  writeFlows: false,
  writeAgents: false,
  readLedger: false,
  manageMembers: false,
};

/** Query parameters a page acts on once and then removes from the URL. */
export const PALETTE_INTENTS = {
  send: 'send',
  create: 'new',
  verify: 'verify',
  invite: 'invite',
} as const;

export type PaletteActionIcon = 'send' | 'plus' | 'bot' | 'shield-check' | 'users';

export interface PaletteNavAction {
  id: string;
  label: string;
  icon: PaletteActionIcon;
  href: string;
}

const intent = (path: string, name: string) => `${path}?${name}=1`;

/**
 * Whether Settings > Members exists. It shipped with T7.5 (D-163), so "Invite a team member" is
 * shown to members who may invite; the flag stays so tests can exercise both states (D-89).
 */
const MEMBERS_TAB_READY: boolean = true;

/** The prototype's actions, in its order, that this member's role allows. */
export function paletteNavActions(
  base: string,
  can: PaletteAbilities,
  membersReady = MEMBERS_TAB_READY,
): PaletteNavAction[] {
  const actions: (PaletteNavAction | false)[] = [
    can.sendEvents && {
      id: 'action:send-event',
      label: 'Send a test event',
      icon: 'send',
      href: intent(`${base}/events`, PALETTE_INTENTS.send),
    },
    can.writeFlows && {
      id: 'action:new-flow',
      label: 'Create a flow',
      icon: 'plus',
      href: intent(`${base}/flows`, PALETTE_INTENTS.create),
    },
    can.writeAgents && {
      id: 'action:new-agent',
      label: 'Create an agent',
      icon: 'bot',
      href: intent(`${base}/agents`, PALETTE_INTENTS.create),
    },
    can.readLedger && {
      id: 'action:verify-ledger',
      label: 'Verify ledger integrity',
      icon: 'shield-check',
      href: intent(`${base}/ledger`, PALETTE_INTENTS.verify),
    },
    can.manageMembers &&
      membersReady && {
        id: 'action:invite',
        label: 'Invite a team member',
        icon: 'users',
        href: intent(`${base}/settings/members`, PALETTE_INTENTS.invite),
      },
  ];
  return actions.filter((action): action is PaletteNavAction => action !== false);
}

/** The workspace search response (mirrors @weir/core PaletteSearchResults). */
export interface PaletteResults {
  flows: { id: string; name: string; version: number | null }[];
  agents: { id: string; name: string; model: string }[];
  contracts: { id: string; name: string; version: number }[];
  runs: { id: string; flowName: string }[];
  events: { id: string; name: string }[];
}

export type PaletteResultGroup = 'Flows' | 'Agents' | 'Contracts' | 'Runs' | 'Events';

export interface PaletteResultEntry {
  id: string;
  group: PaletteResultGroup;
  label: string;
  /** Trailing text: version, model or ID. */
  trail: string;
  /** IDs are shown in the mono font. */
  trailMono: boolean;
  href: string;
  /** Matched by the server (ID or correlation ID), so the label filter does not apply. */
  matched: true;
}

const seg = encodeURIComponent;

/** Search results as palette entries, in the prototype's group order. */
export function paletteResultEntries(base: string, results: PaletteResults): PaletteResultEntry[] {
  const entry = (
    id: string,
    group: PaletteResultGroup,
    label: string,
    trail: string,
    trailMono: boolean,
    href: string,
  ): PaletteResultEntry => ({ id, group, label, trail, trailMono, href, matched: true });
  return [
    ...results.flows.map((f) =>
      entry(
        `flow:${f.id}`,
        'Flows',
        f.name,
        f.version === null ? 'Draft' : `v${f.version}`,
        false,
        `${base}/flows/${seg(f.id)}`,
      ),
    ),
    ...results.agents.map((a) =>
      entry(`agent:${a.id}`, 'Agents', a.name, a.model, false, `${base}/agents/${seg(a.id)}`),
    ),
    ...results.contracts.map((c) =>
      entry(
        `contract:${c.id}`,
        'Contracts',
        c.name,
        `v${c.version}`,
        false,
        `${base}/contracts/${seg(c.id)}`,
      ),
    ),
    ...results.runs.map((r) =>
      entry(`run:${r.id}`, 'Runs', r.flowName, r.id, true, `${base}/runs/${seg(r.id)}`),
    ),
    ...results.events.map((e) =>
      entry(`event:${e.id}`, 'Events', e.name, e.id, true, `${base}/events?event=${seg(e.id)}`),
    ),
  ];
}
