'use client';

// Developers > MCP server (T7.8, prototype gov-pages.md §3.2, SPEC FR-111, FR-33, D-13, D-41,
// D-164, D-263 to D-266): the workspace's MCP endpoint, a live handshake test (initialize +
// tools/list with an API key the person pastes, used once and not kept), the two ways to connect
// (OAuth with the URL alone, or an API key header) for Claude Desktop, Claude Code and any other
// client, and the active contracts exposed as tools. The clients people authorised through OAuth,
// with Revoke (owners and admins), have their own page, Developers > OAuth clients (D-338).

import type { ContractRisk, McpOAuthClientRow } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  RiskBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import {
  CheckCircle2,
  Copy,
  Loader2,
  MonitorSmartphone,
  PlugZap,
  ScrollText,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useId, useState, useTransition } from 'react';
import {
  listMcpOAuthClientsAction,
  revokeMcpOAuthClientAction,
  testMcpHandshake,
} from '../../../../../actions/mcp';
import { Ago } from '../../../../../components/ago';
import {
  authorisedByLine,
  handshakeSummary,
  type McpAuthMode,
  mcpSnippets,
} from '../../../../../lib/developers/mcp';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { copyText } from '../../contracts/[id]/copy';
import { useReturnFocus } from '../../events/use-return-focus';
import { CodeBlock } from './code-block';

interface McpToolRow {
  contractId: string;
  toolName: string;
  title: string;
  risk: ContractRisk;
}

interface McpTabProps {
  params: { org: string; ws: string };
  url: string;
  tools: McpToolRow[];
  contractsBase: string;
  /** Developers > OAuth clients, where clients allowed through OAuth are listed (D-338). */
  oauthClientsHref: string;
}

const AUTH_MODES: { mode: McpAuthMode; label: string; description: string }[] = [
  {
    mode: 'oauth',
    label: 'Sign in with Weir',
    description:
      'Add the URL to your client. It opens Weir in your browser, you choose the workspace and allow it, and it then acts as you. Owners and admins can allow clients.',
  },
  {
    mode: 'api-key',
    label: 'API key',
    description:
      'Send an API key with the contracts:call scope as a bearer token. The key’s allowed contracts decide the tools.',
  },
];

function formatDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

function Row({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 border-b py-2.5 last:border-b-0 sm:grid-cols-[7rem_1fr] sm:gap-3">
      <dt className="text-[13px] text-muted-foreground">{term}</dt>
      <dd className="min-w-0 text-[13.5px]">{children}</dd>
    </div>
  );
}

function HandshakeDialog({
  params,
  onPassed,
}: {
  params: McpTabProps['params'];
  onPassed: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const inputId = useId();
  const errorId = useId();
  // Focus goes back to "Test handshake" when the dialog closes, as in the other dialogs.
  const restoreFocus = useReturnFocus(open);

  const reset = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setApiKey('');
      setError(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    startTransition(async () => {
      const result = await testMcpHandshake({ ...params, apiKey });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      reset(false);
      onPassed();
      toast.success('Handshake OK', { description: handshakeSummary(result.tools, result.ms) });
    });
  };

  return (
    <Dialog open={open} onOpenChange={reset}>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <PlugZap aria-hidden="true" />
        Test handshake
      </Button>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={submit} className="contents">
          <DialogHeader>
            <DialogTitle>Test handshake</DialogTitle>
            <DialogDescription>
              Runs initialize and tools/list against this workspace’s MCP server. The key is used
              once and is not stored.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={inputId}>API key</Label>
            <Input
              id={inputId}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="cdt_…"
              className="font-mono"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
            <p className="text-[12.5px] text-muted-foreground">
              Needs the contracts:call scope. Create one in API keys.
            </p>
            {error ? (
              <Alert variant="danger" id={errorId} role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending ? (
                <>
                  <Loader2 aria-hidden="true" className="animate-spin" />
                  Testing…
                </>
              ) : (
                'Run test'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ClientSnippets({ url, mode }: { url: string; mode: McpAuthMode }) {
  const snippets = mcpSnippets(url, mode);
  return (
    <Tabs defaultValue={snippets[0]?.client}>
      <TabsList aria-label="MCP client">
        {snippets.map((s) => (
          <TabsTrigger key={s.client} value={s.client}>
            {s.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {snippets.map((s) => (
        <TabsContent key={s.client} value={s.client} className="mt-3 flex flex-col gap-2">
          <div className="flex items-start justify-between gap-3">
            <p className="text-[13px] text-muted-foreground">{s.hint}</p>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void copyText(s.code, 'Config copied')}
              aria-label={`Copy ${s.label} config`}
            >
              <Copy aria-hidden="true" />
              Copy
            </Button>
          </div>
          <CodeBlock label={`${s.label} config`} code={s.code} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

/**
 * Clients people allowed through OAuth, with Revoke (D-265, D-266). Owners and admins only.
 * Developers > OAuth clients (D-338).
 */
export function AuthorisedClients({
  params,
  initial,
  timeZone,
  renderedAt,
}: {
  params: McpTabProps['params'];
  initial: McpOAuthClientRow[] | null;
  timeZone: string;
  renderedAt: number;
}) {
  const [clients, setClients] = useState(initial);
  const [revoking, setRevoking] = useState<McpOAuthClientRow | null>(null);
  const [busy, setBusy] = useState(false);

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    const result = await revokeMcpOAuthClientAction(params, revoking.grantId);
    setBusy(false);
    if (!result.ok) {
      toast.error('Access not revoked', { description: result.error });
      return;
    }
    toast.success('Access revoked', { description: revoking.clientName });
    setRevoking(null);
    const fresh = await listMcpOAuthClientsAction(params);
    if (fresh.ok) setClients(fresh.value);
  }

  return (
    <Card className="min-w-0">
      <CardHead
        title="Authorised clients"
        description="Clients people allowed through OAuth. Each acts as the person who allowed it, in this workspace only."
      />
      <CardContent>
        {clients === null ? (
          <EmptyState
            icon={ShieldAlert}
            title="Only owners and admins can see authorised clients"
            description="Ask an owner or admin of your organisation to review or revoke them."
          />
        ) : clients.length === 0 ? (
          <EmptyState
            icon={MonitorSmartphone}
            title="No authorised clients"
            description="When someone allows an MCP client to use this workspace, it appears here."
          />
        ) : (
          <Table aria-label="Authorised clients">
            <TableHeader>
              <TableRow>
                <TableHead>Client</TableHead>
                <TableHead className="max-sm:hidden">Last used</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {clients.map((client) => (
                <TableRow key={client.grantId} data-grant-id={client.grantId}>
                  <TableCell className="align-top">
                    <div className="font-medium">{client.clientName}</div>
                    <div className="text-[12.5px] text-muted-foreground">
                      Returns to <span className="font-mono">{client.redirectHost}</span>
                    </div>
                    <div className="text-[12.5px] text-muted-foreground">
                      {authorisedByLine(client.authorisedByName)} on{' '}
                      {formatDate(client.createdAt, timeZone)}
                    </div>
                    <div className="text-[12.5px] text-muted-foreground sm:hidden">
                      Last used{' '}
                      {client.lastUsedAt ? (
                        <Ago iso={client.lastUsedAt} now={renderedAt} timeZone={timeZone} />
                      ) : (
                        'never'
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap align-top text-muted-foreground max-sm:hidden">
                    {client.lastUsedAt ? (
                      <Ago iso={client.lastUsedAt} now={renderedAt} timeZone={timeZone} />
                    ) : (
                      'Never'
                    )}
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <Button
                      variant="ghost"
                      size="xs"
                      aria-label={`Revoke ${client.clientName}`}
                      onClick={() => setRevoking(client)}
                    >
                      <Trash2 aria-hidden="true" />
                      Revoke
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        busy={busy}
        title={`Revoke access for “${revoking?.clientName ?? ''}”?`}
        description="The client can no longer call contracts in this workspace: its next request fails with 401. To use it again, someone must allow it again. This is recorded in the ledger."
        confirm="Revoke access"
        destructive
        onConfirm={() => void revoke()}
      />
    </Card>
  );
}

export function McpTab({ params, url, tools, contractsBase, oauthClientsHref }: McpTabProps) {
  const [passed, setPassed] = useState(false);
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-4">
        <Card className="min-w-0">
          <CardHead
            title="Workspace MCP server"
            description="Any MCP client, from any vendor, can list and call your contracts as tools."
            action={
              passed ? (
                <Badge variant="success">
                  <CheckCircle2 aria-hidden="true" />
                  Handshake OK
                </Badge>
              ) : null
            }
          />
          <CardContent>
            <dl>
              <Row term="Endpoint">
                <button
                  type="button"
                  className="break-all rounded-sm text-left font-mono text-[12.5px] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={`Copy endpoint ${url}`}
                  onClick={() => void copyText(url, 'Endpoint copied')}
                >
                  {url}
                </button>
              </Row>
              <Row term="Transport">Streamable HTTP</Row>
              <Row term="Auth">
                OAuth (sign in with Weir), or a bearer API key with{' '}
                <code className="font-mono text-[12.5px]">contracts:call</code>
              </Row>
              <Row term="Tools">
                {tools.length} {tools.length === 1 ? 'contract' : 'contracts'}. An API key can be
                limited to some of them
              </Row>
            </dl>
            <div className="mt-3">
              <HandshakeDialog params={params} onPassed={() => setPassed(true)} />
            </div>
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardHead
            title="Client configuration"
            description="Two ways to connect: sign in with Weir, or an API key."
          />
          <CardContent>
            <Tabs defaultValue="oauth">
              <TabsList aria-label="How the client signs in">
                {AUTH_MODES.map((m) => (
                  <TabsTrigger key={m.mode} value={m.mode}>
                    {m.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              {AUTH_MODES.map((m) => (
                <TabsContent key={m.mode} value={m.mode} className="mt-3 flex flex-col gap-3">
                  <p className="text-[13px] text-muted-foreground">{m.description}</p>
                  <ClientSnippets url={url} mode={m.mode} />
                </TabsContent>
              ))}
            </Tabs>
            <p className="mt-3 text-[13px] text-muted-foreground">
              Works with Claude, OpenAI Agents and any client that speaks MCP. Calls go through the
              same gateway checks and land on the same ledger. Clients people allowed are listed
              under{' '}
              <Link href={oauthClientsHref} className="font-medium text-foreground underline">
                OAuth clients
              </Link>
              .
            </p>
          </CardContent>
        </Card>
      </div>

      <Card className="min-w-0 self-start">
        <CardHead
          title="Tools exposed"
          description="Tool names are contract names with dots replaced by underscores."
        />
        <CardContent>
          {tools.length === 0 ? (
            <EmptyState
              icon={ScrollText}
              title="No active contracts"
              description="Create a contract to expose it to MCP clients as a tool."
            />
          ) : (
            <ul aria-label="Tools exposed" className="flex flex-col">
              {tools.map((tool) => (
                <li key={tool.contractId} className="border-b last:border-b-0">
                  <Link
                    href={`${contractsBase}/${tool.contractId}`}
                    className="flex items-center gap-3 rounded-sm py-2.5 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span
                      aria-hidden="true"
                      className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"
                    >
                      <ScrollText className="size-4" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-mono text-[12.5px]">{tool.toolName}</span>
                      <span className="truncate text-[13px] text-muted-foreground">
                        {tool.title}
                      </span>
                    </span>
                    <RiskBadge risk={tool.risk} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
