// The authorization endpoint of the workspace MCP server's OAuth (SPEC FR-111, D-263, D-265). An
// MCP client sends the person here with its authorisation request. The page checks the request
// (client, redirect URI, PKCE, scope, resource), makes the person sign in, and shows the consent
// screen: the client's name, where the person will be sent back to, the organisation, workspace
// and scope. Errors in the client or its redirect URI are shown here; every other error goes back
// to the client (RFC 6749 §4.1.2.1).

import { parseSignInMethod } from '@weir/auth';
import {
  checkMcpAuthorizationRequest,
  type McpAuthorizationRequest,
  mcpConsentOptions,
} from '@weir/core';
import {
  API_KEY_SCOPE_LABELS,
  CLI_OAUTH_COPY,
  CLI_OS_LABELS,
  MCP_OAUTH_COPY,
  MCP_OAUTH_SCOPE_LABELS,
} from '@weir/schemas';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { safeNextPath } from '../../../lib/safe-next-path';
import { getSession } from '../../../server/session';
import { ConsentError, ConsentForm } from './consent-form';

export const metadata: Metadata = { title: 'Allow access to Weir' };
export const dynamic = 'force-dynamic';

/** The parameters of an authorisation request; anything else in the query is ignored. */
const REQUEST_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
  // Weir CLI only (D-345): what it runs on, shown in account settings.
  'cli_os',
  'cli_version',
] as const;

type Search = Promise<Record<string, string | string[] | undefined>>;

/** One value per parameter (RFC 6749 §3.1: a repeated parameter makes the request invalid). */
function requestOf(search: Record<string, string | string[] | undefined>) {
  const request: Record<string, string> = {};
  for (const name of REQUEST_PARAMS) {
    const value = search[name];
    if (value === undefined) continue;
    if (Array.isArray(value)) return null;
    request[name] = value;
  }
  return request;
}

const consentPath = (request: Record<string, string>) =>
  `/oauth/authorize?${new URLSearchParams(request).toString()}`;

export default async function AuthorizePage({ searchParams }: { searchParams: Search }) {
  const request = requestOf(await searchParams);
  if (!request) return <ConsentError message={MCP_OAUTH_COPY.invalidRequest} />;
  const check = await checkMcpAuthorizationRequest(request);
  if (check.kind === 'error') return <ConsentError message={check.message} />;
  if (check.kind === 'redirect') redirect(check.url);

  const here = safeNextPath(consentPath(request));
  const session = await getSession();
  if (!session) redirect(`/sign-in?next=${encodeURIComponent(here)}`);
  const person = {
    id: session.user.id,
    name: session.user.name,
    factors: {
      totpEnabled:
        (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true,
      signInMethod: parseSignInMethod((session.session as { authMethod?: unknown }).authMethod),
    },
  };
  const ask: McpAuthorizationRequest = check.request;
  const organisations = await mcpConsentOptions(person, { cli: ask.cli !== null });
  return (
    <ConsentForm
      request={request}
      clientName={ask.clientName}
      redirectHost={ask.redirectHost}
      scopes={ask.scopes.map((scope) => ({
        scope,
        label:
          ask.cli !== null
            ? API_KEY_SCOPE_LABELS[scope as keyof typeof API_KEY_SCOPE_LABELS]
            : MCP_OAUTH_SCOPE_LABELS[scope as keyof typeof MCP_OAUTH_SCOPE_LABELS],
      }))}
      cli={
        ask.cli === null
          ? null
          : {
              title: CLI_OAUTH_COPY.consentTitle,
              lead: CLI_OAUTH_COPY.consentLead,
              device: `${CLI_OS_LABELS[ask.cli.os as keyof typeof CLI_OS_LABELS] ?? 'another system'}${ask.cli.version ? `, Weir CLI ${ask.cli.version}` : ''}`,
              noOrganisations: CLI_OAUTH_COPY.noOrganisations,
            }
      }
      resourceWorkspaceId={ask.resourceWorkspaceId}
      organisations={organisations}
      person={{ name: session.user.name, email: session.user.email }}
      twoFactorSetupHref={`/two-factor/setup?next=${encodeURIComponent(here)}`}
      signInHref={`/sign-in?next=${encodeURIComponent(here)}`}
    />
  );
}
