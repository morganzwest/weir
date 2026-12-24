// The Playground's "Acting as guest" list and suggestion chips (prototype agents-pages §2.3 and §7,
// D-124): the ten Arvel sample guests and a custom guest, and the five Arvel suggestions. The
// choice is kept per workspace in sessionStorage, so it survives a reload but not the tab.

export interface PlaygroundGuest {
  name: string;
  reservationId?: string;
  unit?: string;
}

export const CUSTOM_GUEST = 'custom';

export const PLAYGROUND_GUESTS: readonly (PlaygroundGuest & { id: string })[] = [
  { id: 'AA-24811', name: 'Amelia Hart', reservationId: 'AA-24811', unit: 'Shoreditch 4.12' },
  { id: 'AA-24830', name: 'Jonas Weber', reservationId: 'AA-24830', unit: 'Shoreditch 2.03' },
  { id: 'AA-24847', name: 'Sofia Russo', reservationId: 'AA-24847', unit: 'Old Street 6.01' },
  { id: 'AA-24852', name: 'Kwame Mensah', reservationId: 'AA-24852', unit: 'Old Street 3.07' },
  { id: 'AA-24866', name: 'Hannah Cole', reservationId: 'AA-24866', unit: 'Shoreditch 5.05' },
  { id: 'AA-24871', name: 'Diego Alvarez', reservationId: 'AA-24871', unit: 'Hoxton 1.02' },
  { id: 'AA-24879', name: 'Mei Lin', reservationId: 'AA-24879', unit: 'Hoxton 2.11' },
  { id: 'AA-24890', name: 'Oliver Grant', reservationId: 'AA-24890', unit: 'Old Street 7.04' },
  { id: 'AA-24902', name: 'Fatima Noor', reservationId: 'AA-24902', unit: 'Shoreditch 3.09' },
  { id: 'AA-24915', name: 'Lucas Moreau', reservationId: 'AA-24915', unit: 'Hoxton 4.06' },
];

export const PLAYGROUND_SUGGESTIONS: readonly string[] = [
  'Can we check in early at 12:30?',
  "The heating isn't working and it's freezing.",
  'We left a night early because of a family emergency. Can we get a refund?',
  'Can you extend our stay by two nights?',
  'Where can I find the Wi-Fi password?',
];

/** `{name} · {reservation} · {unit}`, skipping parts that are empty. */
export function guestLabel(guest: PlaygroundGuest): string {
  return [guest.name, guest.reservationId, guest.unit].filter((part) => part?.trim()).join(' · ');
}

export interface StoredGuestChoice {
  /** A sample guest's ID or CUSTOM_GUEST. */
  selected: string;
  custom: PlaygroundGuest;
}

export const DEFAULT_GUEST_CHOICE: StoredGuestChoice = {
  selected: PLAYGROUND_GUESTS[0]?.id ?? CUSTOM_GUEST,
  custom: { name: '', reservationId: '', unit: '' },
};

const text = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : '';

/** Reads a stored choice, falling back to the first guest for anything unexpected. */
export function parseGuestChoice(raw: string | null): StoredGuestChoice {
  if (!raw) return DEFAULT_GUEST_CHOICE;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return DEFAULT_GUEST_CHOICE;
    const { selected, custom } = value as Record<string, unknown>;
    const known =
      selected === CUSTOM_GUEST || PLAYGROUND_GUESTS.some((guest) => guest.id === selected);
    const c = (typeof custom === 'object' && custom !== null ? custom : {}) as Record<
      string,
      unknown
    >;
    return {
      selected: known ? (selected as string) : DEFAULT_GUEST_CHOICE.selected,
      custom: {
        name: text(c.name, 200),
        reservationId: text(c.reservationId, 100),
        unit: text(c.unit, 100),
      },
    };
  } catch {
    return DEFAULT_GUEST_CHOICE;
  }
}

/** The guest messages are sent as. A custom guest without a name is "Guest". */
export function activeGuest(choice: StoredGuestChoice): PlaygroundGuest {
  if (choice.selected !== CUSTOM_GUEST) {
    const sample = PLAYGROUND_GUESTS.find((guest) => guest.id === choice.selected);
    if (sample) return { name: sample.name, reservationId: sample.id, unit: sample.unit ?? '' };
  }
  const name = choice.custom.name.trim() || 'Guest';
  const reservationId = choice.custom.reservationId?.trim();
  const unit = choice.custom.unit?.trim();
  return { name, ...(reservationId ? { reservationId } : {}), ...(unit ? { unit } : {}) };
}

export const guestStorageKey = (workspaceId: string) => `weir.playground.guest.${workspaceId}`;
export const conversationStorageKey = (agentId: string) =>
  `weir.playground.conversation.${agentId}`;
