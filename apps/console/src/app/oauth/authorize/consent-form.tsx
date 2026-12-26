'use client';

// The consent screen (D-265): who is asking (the client's own name, which Weir cannot verify, so it
// is shown with where the person is sent back to), as whom, in which organisation and workspace,
// and with what scope. "Allow" and "Deny" send the browser to the client's redirect URI.

import type { McpConsentOrganisation } from '@weir/core';
import { MCP_OAUTH_COPY } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { BadgeCheck, CircleX, Loader2, ShieldAlert, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useId, useState, useTransition } from 'react';
import { approveMcpClientAction, denyMcpClientAction } from '../../../actions/mcp-oauth';

interface ScopeOption {
  scope: string;
  label: string;
}

/** The first-party Weir CLI (D-345): its own title and copy, and scopes limited by role. */
interface CliVariant {
  title: string;
  lead: string;
  /** For example "macOS, Weir CLI 0.1.0". */
  device: string;
  noOrganisations: string;
}

export function ConsentError({ message }: { message: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-heading text-xl">
          <h1>This client cannot connect</h1>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Alert variant="danger" role="alert">
          <CircleX aria-hidden="true" />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      </CardContent>
    </Card>
  );
}

export function ConsentForm({
  request,
  clientName,
  redirectHost,
  scopes,
  resourceWorkspaceId,
  organisations,
  person,
  twoFactorSetupHref,
  signInHref,
  cli = null,
}: {
  request: Record<string, string>;
  clientName: string;
  redirectHost: string;
  scopes: ScopeOption[];
  resourceWorkspaceId: string | null;
  organisations: McpConsentOrganisation[];
  person: { name: string; email: string };
  twoFactorSetupHref: string;
  signInHref: string;
  cli?: CliVariant | null;
}) {
  // The client's MCP URL names one workspace: only that one can be chosen.
  const allowed = organisations
    .map((org) => ({
      ...org,
      workspaces:
        resourceWorkspaceId === null
          ? org.workspaces
          : org.workspaces.filter((ws) => ws.id === resourceWorkspaceId),
    }))
    .filter((org) => org.workspaces.length > 0);
  const [orgSlug, setOrgSlug] = useState(allowed[0]?.slug ?? '');
  const org = allowed.find((o) => o.slug === orgSlug) ?? allowed[0];
  const [workspaceId, setWorkspaceId] = useState(allowed[0]?.workspaces[0]?.id ?? '');
  const workspace = org?.workspaces.find((ws) => ws.id === workspaceId) ?? org?.workspaces[0];
  const [chosen, setChosen] = useState<string[]>(scopes.map((s) => s.scope));
  // D-346: the CLI offers only what the person's role can do in the chosen organisation.
  const usable = (scope: string) => cli === null || (org?.usableScopes.includes(scope) ?? false);
  const effective = chosen.filter(usable);
  const [error, setError] = useState<{ message: string; signIn?: boolean } | null>(null);
  const [pending, startTransition] = useTransition();
  const [deciding, setDeciding] = useState<'allow' | 'deny' | null>(null);
  const ids = { org: useId(), ws: useId(), scopes: useId(), error: useId() };

  const needsTwoFactor = org?.twoFactor === 'setup';
  const canAllow = org !== undefined && workspace !== undefined && effective.length > 0;

  const decide = (decision: 'allow' | 'deny') => {
    setError(null);
    setDeciding(decision);
    startTransition(async () => {
      const result =
        decision === 'allow'
          ? await approveMcpClientAction({
              request,
              org: org?.slug ?? '',
              workspaceId: workspace?.id ?? '',
              scopes: effective,
            })
          : await denyMcpClientAction({ request });
      if (result.ok) {
        window.location.assign(result.url);
        return;
      }
      setDeciding(null);
      setError({ message: result.error, signIn: result.code === 'signed_out' });
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-heading text-xl">
          <h1>{cli ? cli.title : MCP_OAUTH_COPY.consentTitle(clientName)}</h1>
        </CardTitle>
        <CardDescription>
          {cli ? (
            <>
              Signed in as {person.name} ({person.email}). {cli.lead}
            </>
          ) : (
            <>
              Signed in as {person.name} ({person.email}). After you decide, you go back to{' '}
              <span className="font-mono text-foreground">{redirectHost}</span>.
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {cli ? (
          <Alert variant="info">
            <BadgeCheck aria-hidden="true" />
            <AlertTitle>Verified: Weir CLI</AlertTitle>
            <AlertDescription>
              Made by Weir, running on {cli.device}. Allow it only if you ran weir login just now.
              You go back to the terminal on this computer.
            </AlertDescription>
          </Alert>
        ) : (
          <Alert variant="warning">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription>
              The client chose the name “{clientName}” itself. Allow it only if you started
              connecting it just now and you trust {redirectHost}.
            </AlertDescription>
          </Alert>
        )}

        {allowed.length === 0 ? (
          <Alert variant="danger" role="alert">
            <ShieldAlert aria-hidden="true" />
            <AlertDescription>
              {resourceWorkspaceId !== null && organisations.length > 0
                ? MCP_OAUTH_COPY.resourceWorkspace
                : cli
                  ? cli.noOrganisations
                  : MCP_OAUTH_COPY.noOrganisations}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={ids.org}>Organisation</Label>
              <Select
                value={org?.slug ?? ''}
                onValueChange={(slug) => {
                  setOrgSlug(slug);
                  const next = allowed.find((o) => o.slug === slug);
                  setWorkspaceId(next?.workspaces[0]?.id ?? '');
                }}
                disabled={allowed.length === 1 || pending}
              >
                <SelectTrigger id={ids.org} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {allowed.map((o) => (
                    <SelectItem key={o.slug} value={o.slug}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={ids.ws}>Workspace</Label>
              <Select
                value={workspace?.id ?? ''}
                onValueChange={setWorkspaceId}
                disabled={(org?.workspaces.length ?? 0) <= 1 || pending}
              >
                <SelectTrigger id={ids.ws} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {org?.workspaces.map((ws) => (
                    <SelectItem key={ws.id} value={ws.id}>
                      {ws.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[12.5px] text-muted-foreground">
                {cli
                  ? 'The CLI can use this workspace only.'
                  : 'The client can use this workspace only.'}
              </p>
            </div>
            <fieldset className="flex flex-col gap-2" aria-describedby={ids.scopes}>
              <legend className="mb-1 font-medium text-[13.5px]">Access</legend>
              {scopes.map((s) => {
                const id = `${ids.scopes}-${s.scope}`;
                const allowedForRole = usable(s.scope);
                return (
                  <div key={s.scope} className="flex items-start gap-2.5">
                    <Checkbox
                      id={id}
                      checked={allowedForRole && chosen.includes(s.scope)}
                      disabled={pending || !allowedForRole}
                      onCheckedChange={(checked) =>
                        setChosen((current) =>
                          checked === true
                            ? [...new Set([...current, s.scope])]
                            : current.filter((c) => c !== s.scope),
                        )
                      }
                    />
                    <Label htmlFor={id} className="flex flex-col items-start gap-0.5 font-normal">
                      <span>{s.label}</span>
                      <code className="font-mono text-[12px] text-muted-foreground">{s.scope}</code>
                      {allowedForRole ? null : (
                        <span className="text-[12.5px] text-muted-foreground">
                          Your role ({org?.role}) cannot use this.
                        </span>
                      )}
                    </Label>
                  </div>
                );
              })}
              <p id={ids.scopes} className="text-[12.5px] text-muted-foreground">
                {cli
                  ? 'The CLI acts as you, in this workspace only, and never with more than your role allows. Every call is recorded in the ledger. Sign it out with weir logout, or in Account, Weir CLI sessions.'
                  : 'The client acts as you: every call goes through the gateway checks and is recorded in the ledger. You or an admin can revoke access in Developers, OAuth clients.'}
              </p>
            </fieldset>
            {needsTwoFactor ? (
              <Alert variant="warning" role="status">
                <ShieldAlert aria-hidden="true" />
                <AlertTitle>Two-factor authentication required</AlertTitle>
                <AlertDescription>
                  {MCP_OAUTH_COPY.twoFactor}{' '}
                  <Link href={twoFactorSetupHref} className="font-medium underline">
                    Set up two-factor
                  </Link>
                </AlertDescription>
              </Alert>
            ) : null}
          </>
        )}

        {error ? (
          <Alert variant="danger" id={ids.error} role="alert">
            <CircleX aria-hidden="true" />
            <AlertDescription>
              {error.message}{' '}
              {error.signIn ? (
                <Link href={signInHref} className="font-medium underline">
                  Sign in
                </Link>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
      <CardFooter className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={pending} onClick={() => decide('deny')}>
          {pending && deciding === 'deny' ? (
            <Loader2 aria-hidden="true" className="animate-spin" />
          ) : null}
          Deny
        </Button>
        <Button
          disabled={pending || !canAllow || needsTwoFactor || allowed.length === 0}
          onClick={() => decide('allow')}
          aria-describedby={error ? ids.error : undefined}
        >
          {pending && deciding === 'allow' ? (
            <Loader2 aria-hidden="true" className="animate-spin" />
          ) : null}
          Allow
        </Button>
      </CardFooter>
    </Card>
  );
}
