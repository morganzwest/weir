// Contract page tabs (prototype agents-pages §5). Kept out of the client view so the server page
// can read the list (a `'use client'` module exports references, not values).

export const CONTRACT_TABS = ['schema', 'access', 'expose', 'versions', 'calls'] as const;
export type ContractTab = (typeof CONTRACT_TABS)[number];

export const CONTRACT_TAB_LABELS: Record<ContractTab, string> = {
  schema: 'Schema',
  access: 'Access',
  expose: 'MCP and API',
  versions: 'Versions',
  calls: 'Recent calls',
};

/** `?tab=` value, or the Schema tab. */
export function contractTab(value: string | undefined): ContractTab {
  return (CONTRACT_TABS as readonly string[]).includes(value ?? '')
    ? (value as ContractTab)
    : 'schema';
}
