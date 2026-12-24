// GET /v1/me: who and where a credential acts as. Any valid credential may call it.

import { type ProblemDetails, WeirApiError } from '@weirlabs/sdk';

type MeCredential =
  | { kind: 'api_key'; name: string; prefix: string; expiresAt: string | null }
  | { kind: 'oauth'; client: string; grantId: string; sessionExpiresAt: string };

export interface Me {
  credential: MeCredential;
  person: { id: string; name: string; email: string } | null;
  role: string | null;
  organisation: { id: string; name: string; slug: string };
  workspace: { id: string; name: string };
  scopes: string[];
}

export const workspaceLabel = (me: Me): string => `${me.organisation.name} / ${me.workspace.name}`;

/** Calls /v1/me with `fetchImpl`, which adds the credential. Throws WeirApiError on failure. */
export async function fetchMe(host: string, fetchImpl: typeof fetch): Promise<Me> {
  const response = await fetchImpl(`${host}/v1/me`, {
    headers: { accept: 'application/json, application/problem+json' },
  });
  if (response.ok) return (await response.json()) as Me;
  const text = await response.text().catch(() => '');
  let problem: ProblemDetails;
  try {
    problem = JSON.parse(text) as ProblemDetails;
    if (typeof problem.status !== 'number') throw new Error('not problem details');
  } catch {
    problem = {
      type: 'about:blank',
      title: response.statusText || `HTTP ${response.status}`,
      status: response.status,
      detail: `The API answered ${response.status}.`,
    };
  }
  throw new WeirApiError(problem);
}
