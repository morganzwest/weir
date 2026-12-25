// The in-page tabs of rail pages (D-338), chosen with `?view=`: a page that would otherwise stack
// unrelated cards shows one view at a time. The first view of each list is the default and is
// linked without a query.

export interface RailView<K extends string = string> {
  key: K;
  label: string;
}

export const MEMBERS_VIEWS = [
  // Not "Members", which is the rail link of the page itself.
  { key: 'members', label: 'People' },
  { key: 'covers', label: 'Covers' },
] as const satisfies readonly RailView[];

export const PROVIDERS_VIEWS = [
  { key: 'providers', label: 'Providers' },
  { key: 'engines', label: 'Decision engines' },
] as const satisfies readonly RailView[];

export const BILLING_VIEWS = [
  { key: 'usage', label: 'Usage' },
  { key: 'spend', label: 'Model spend' },
  { key: 'alerts', label: 'Spend alerts' },
] as const satisfies readonly RailView[];

export const API_VIEWS = [
  { key: 'http', label: 'HTTP API' },
  { key: 'sdk', label: 'TypeScript SDK' },
] as const satisfies readonly RailView[];

type KeyOf<V extends readonly RailView[]> = V[number]['key'];

/** The requested view if the page has it, else the page's first view. */
export function pickView<V extends readonly [RailView, ...RailView[]]>(
  views: V,
  requested: string | undefined,
): KeyOf<V> {
  const found = views.find((view) => view.key === requested);
  return (found ?? views[0]).key as KeyOf<V>;
}

/**
 * Usage and spend (`/settings/billing`): an explicit `view` wins; a spend alert link (`?alert=`, from notifications)
 * opens Spend alerts; spend filters (`?range=`, `?workspace=`) open Model spend.
 */
export function billingView(query: {
  view?: string | undefined;
  alert?: string | undefined;
  range?: string | undefined;
  workspace?: string | undefined;
}): KeyOf<typeof BILLING_VIEWS> {
  if (BILLING_VIEWS.some((view) => view.key === query.view)) {
    return pickView(BILLING_VIEWS, query.view);
  }
  if (query.alert) return 'alerts';
  if (query.range || query.workspace) return 'spend';
  return 'usage';
}

/** The link to one view of a page. */
export function viewHref(pageHref: string, views: readonly RailView[], key: string): string {
  return views[0]?.key === key ? pageHref : `${pageHref}?${new URLSearchParams({ view: key })}`;
}
