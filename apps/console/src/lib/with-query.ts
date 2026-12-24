// A path with a page's incoming query string added (D-338): moved pages redirect with the query
// they were given, so links such as the HubSpot install callback keep working. Parameters already
// on the target win over incoming ones with the same name.

export function withQuery(
  target: string,
  query: Readonly<Record<string, string | string[] | undefined>>,
): string {
  const [path = '', own = ''] = target.split('?', 2);
  const params = new URLSearchParams(own);
  const fixed = new Set(params.keys());
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || fixed.has(key)) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}
