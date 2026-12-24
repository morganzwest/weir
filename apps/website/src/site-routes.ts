import { designPages, notFoundPage, routes, type SiteRoute } from './generated/routes';

export { designPages, notFoundPage, routes };

/** The design page served at a path, given as its segments ([] for the home page). */
export function findRoute(segments: readonly string[]): SiteRoute | undefined {
  const path = `/${segments.join('/')}`;
  return routes.find((r) => r.path === path);
}
