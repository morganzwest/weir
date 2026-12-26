'use client';

// Developers > Connections (T7.10, outbound MCP connectors): the workspace's remote MCP servers.
// Add connection (Streamable HTTP URL, no authentication, a bearer token or OAuth client
// credentials, sealed by the vault and never shown again), Edit (rename, or replace the
// credentials of the same kind, then test), Test connection (initialize + tools/list), and per
// tool: enable it as a connector contract, override its risk tier and require approval for
// agents' calls. Each enabled tool has Policies (D-223 to D-228): redaction, locked arguments,
// caching and limits, in a sheet. Delete states what happens to the tools' contracts, and asks for
// the name to be typed while tools are enabled. Owners and admins only.
//
// OAuth (sign in, D-300, D-301): adding such a connection sends the admin to the server's
// authorisation server and back; "Sign in" or "Reconnect" (after Weir's sign-in expired) does the
// same. "Sync now" re-reads the tools at once; Weir also re-syncs connected servers every 30
// minutes (D-302), so "Last synced" moves on its own.

import {
  MCP_AUTH_KINDS,
  MCP_AUTH_LABELS,
  MCP_CONNECTION_COPY,
  type McpAuthKind,
  type McpConnectionView,
  type McpToolView,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from '@weir/ui';
import {
  CircleCheck,
  CircleX,
  Info,
  Loader2,
  LogIn,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import {
  beginMcpSignInAction,
  createMcpConnectionAction,
  deleteMcpConnectionAction,
  type McpSaveResult,
  testMcpConnectionAction,
  updateMcpConnectionAction,
  updateMcpToolAction,
} from '../../../../../actions/mcp-connections';
import {
  BrowseEntries,
  BrowseList,
  BrowseNoMatches,
  BrowseProvider,
  BrowseRow,
  BrowseToolbar,
  useBrowse,
} from '../../../../../components/browse/browse';
import {
  type OverflowAction,
  OverflowActions,
} from '../../../../../components/overflow/overflow-actions';
import { textMatches } from '../../../../../lib/browse';
import { mcpConnectionEntry } from '../../../../../lib/developers/browse-entries';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { ToolPoliciesSheet } from './tool-policies-sheet';
import { policySummary } from './tool-policy-form';

const STATUS: Record<McpConnectionView['status'], { status: string; label: string }> = {
  connected: { status: 'connected', label: 'Connected' },
  failed: { status: 'failed', label: 'Failed' },
  untested: { status: 'untested', label: 'Not tested' },
};

/** Whether the connection signs in with OAuth and Weir holds no sign-in (D-301). */
const needsSignIn = (c: McpConnectionView) =>
  c.authKind === 'oauth_authorization_code' && c.signedInAt === null;

function statusOf(c: McpConnectionView): { status: string; label: string } {
  if (needsSignIn(c) && c.status !== 'failed') {
    return { status: 'disconnected', label: 'Sign in needed' };
  }
  return STATUS[c.status];
}

/** How a sign-in came back from the callback (`?signin=`), as fixed copy. */
export type SignInNotice = 'connected' | 'failed' | 'cancelled' | 'expired' | 'forbidden';

const SIGN_IN_NOTICES: Record<
  SignInNotice,
  { variant: 'success' | 'danger' | 'info'; title: string; description: string }
> = {
  connected: {
    variant: 'success',
    title: 'Signed in',
    description: 'Weir signed in to the server and listed its tools. Enable the ones you need.',
  },
  failed: {
    variant: 'danger',
    title: 'Sign-in did not finish',
    description:
      'The server or its authorisation server refused it. Check the connection below, then sign in again.',
  },
  cancelled: {
    variant: 'info',
    title: 'Sign-in cancelled',
    description: MCP_CONNECTION_COPY.signInCancelled,
  },
  expired: {
    variant: 'danger',
    title: 'Sign-in expired',
    description: MCP_CONNECTION_COPY.signInInvalid,
  },
  forbidden: {
    variant: 'danger',
    title: 'Sign-in not allowed',
    description: 'Only owners and admins can sign in to an MCP server.',
  },
};

/** Sends the browser to the authorisation server when a save started a sign-in. */
function followSignIn(value: McpSaveResult): boolean {
  if (!value.signIn) return false;
  window.location.assign(value.signIn.authorizationUrl);
  return true;
}

const RISK_CHOICES = ['suggested', 'low', 'medium', 'high'] as const;
type Risk = 'low' | 'medium' | 'high';
const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

const STORED_HINT = 'Stored encrypted and never shown again.';

function formatTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  }).format(new Date(iso));
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

function hints(tool: McpToolView): string[] {
  const out: string[] = [];
  if (tool.annotations.readOnlyHint) out.push('Read-only');
  if (tool.annotations.destructiveHint) out.push('Destructive');
  if (tool.annotations.idempotentHint) out.push('Idempotent');
  return out;
}

/** Moves focus to the first invalid field of a form after its errors render. */
function focusFirstInvalid(formId: string) {
  requestAnimationFrame(() => {
    document.getElementById(formId)?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  });
}

type ToolChange = { enabled?: boolean; riskOverride?: Risk | null; requireApproval?: boolean };

/** A tool's risk tier, approval and enabled controls; in table cells, or stacked on mobile. */
function ToolControls({
  tool,
  disabled,
  busy,
  onChange,
  part,
}: {
  tool: McpToolView;
  disabled: boolean;
  busy: boolean;
  onChange: (input: ToolChange, done: string) => void;
  part: 'risk' | 'approval' | 'enabled';
}) {
  const blocked = !tool.enabled && (tool.problem !== null || !tool.available);
  if (part === 'risk') {
    return (
      <div className="grid justify-items-start gap-1.5">
        <RiskBadge risk={tool.risk} />
        <Select
          value={tool.riskOverride ?? 'suggested'}
          disabled={disabled}
          onValueChange={(value) =>
            onChange(
              { riskOverride: value === 'suggested' ? null : (value as Risk) },
              'Risk tier saved',
            )
          }
        >
          <SelectTrigger
            size="sm"
            className="w-[190px]"
            aria-label={`Risk tier of ${tool.contractName}`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RISK_CHOICES.map((choice) => (
              <SelectItem key={choice} value={choice}>
                {choice === 'suggested'
                  ? `Suggested (${capitalise(tool.suggestedRisk)})`
                  : capitalise(choice)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    );
  }
  if (part === 'approval') {
    return (
      <div className="flex items-center gap-2">
        <Switch
          checked={tool.requireApproval}
          disabled={disabled}
          aria-label={`Require approval for agents calling ${tool.contractName}`}
          onCheckedChange={(checked) =>
            onChange(
              { requireApproval: checked },
              checked ? 'Approval required' : 'Approval no longer required',
            )
          }
        />
        <span className="text-[12.5px] text-muted-foreground">
          {tool.requireApproval ? 'Required' : 'Not required'}
        </span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Switch
        checked={tool.enabled}
        disabled={disabled || blocked}
        aria-label={`Enable ${tool.contractName}`}
        onCheckedChange={(checked) =>
          onChange(
            { enabled: checked },
            checked ? `${tool.contractName} enabled` : `${tool.contractName} disabled`,
          )
        }
      />
      <span className="text-[12.5px] text-muted-foreground">{tool.enabled ? 'On' : 'Off'}</span>
      {busy ? (
        <Loader2 aria-hidden="true" className="size-4 animate-spin text-muted-foreground" />
      ) : null}
    </div>
  );
}

/**
 * A connection's tools. While a search matches some tools but not the connection itself, only
 * those tools show, with a way to see the rest (D-341).
 */
function ConnectionTools({
  connection,
  disabled,
  busyTool,
  onChange,
  onPolicies,
}: {
  connection: McpConnectionView;
  disabled: boolean;
  busyTool: string | null;
  onChange: (tool: McpToolView, input: ToolChange, done: string) => void;
  onPolicies: (tool: McpToolView) => void;
}) {
  const { state } = useBrowse();
  const [showAll, setShowAll] = useState(false);
  const own = [connection.name, connection.url, `${connection.prefix}.*`];
  const matching =
    state.q.trim() === '' || textMatches(own, state.q)
      ? connection.tools
      : connection.tools.filter((tool) =>
          textMatches([tool.name, tool.title, tool.contractName], state.q),
        );
  const narrowed = matching.length > 0 && matching.length < connection.tools.length;
  const tools = narrowed && !showAll ? matching : connection.tools;
  return (
    <div className="grid min-w-0 gap-2">
      {narrowed ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted-foreground">
          {showAll
            ? `Showing all ${connection.tools.length} tools.`
            : `${matching.length} of ${connection.tools.length} tools match the search.`}
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0"
            onClick={() => setShowAll((all) => !all)}
          >
            {showAll ? 'Show only matching tools' : 'Show all tools'}
          </Button>
        </p>
      ) : null}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Tool</TableHead>
            <TableHead className="max-sm:hidden">Risk</TableHead>
            <TableHead className="max-sm:hidden">Approval</TableHead>
            <TableHead className="max-sm:hidden">Enabled</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tools.map((tool) => {
            const controls = {
              tool,
              disabled,
              busy: busyTool === tool.name,
              onChange: (input: ToolChange, done: string) => onChange(tool, input, done),
            };
            return (
              <TableRow key={tool.name}>
                <TableCell className="align-top sm:min-w-[220px]">
                  <div className="grid gap-1 whitespace-normal">
                    <span className="font-medium text-[13.5px]">{tool.title}</span>
                    <span className="break-all font-mono text-[12px] text-muted-foreground">
                      {tool.contractName}
                    </span>
                    {tool.description ? (
                      <span className="text-[12.5px] text-muted-foreground">
                        {tool.description}
                      </span>
                    ) : null}
                    <span className="flex flex-wrap gap-1">
                      {hints(tool).map((h) => (
                        <Badge key={h} variant="outline">
                          {h}
                        </Badge>
                      ))}
                      {!tool.available ? <Badge variant="warning">No longer listed</Badge> : null}
                    </span>
                    {tool.problem ? (
                      <span className="text-[12.5px] text-warning-foreground">
                        Can’t be enabled: {tool.problem}
                      </span>
                    ) : null}
                    {tool.enabled ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={disabled}
                          aria-label={`Policies for ${tool.contractName}`}
                          onClick={() => onPolicies(tool)}
                        >
                          <SlidersHorizontal aria-hidden="true" />
                          Policies
                        </Button>
                        {tool.policyUnreadable ? (
                          <Badge variant="warning">
                            <TriangleAlert aria-hidden="true" />
                            Policies need saving again
                          </Badge>
                        ) : (
                          policySummary(tool).map((words) => (
                            <Badge key={words} variant="outline">
                              {words}
                            </Badge>
                          ))
                        )}
                      </div>
                    ) : null}
                    {/* Below `sm` the controls stack here, so none scroll off-screen. */}
                    <div className="mt-2 grid gap-2.5 sm:hidden">
                      <div className="grid gap-1">
                        <span className="text-[12px] text-muted-foreground">Risk</span>
                        <ToolControls {...controls} part="risk" />
                      </div>
                      <div className="grid gap-1">
                        <span className="text-[12px] text-muted-foreground">Approval</span>
                        <ToolControls {...controls} part="approval" />
                      </div>
                      <div className="grid gap-1">
                        <span className="text-[12px] text-muted-foreground">Enabled</span>
                        <ToolControls {...controls} part="enabled" />
                      </div>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="align-top max-sm:hidden">
                  <ToolControls {...controls} part="risk" />
                </TableCell>
                <TableCell className="align-top max-sm:hidden">
                  <ToolControls {...controls} part="approval" />
                </TableCell>
                <TableCell className="align-top max-sm:hidden">
                  <ToolControls {...controls} part="enabled" />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

export function ConnectionsTab({
  params,
  initial,
  timeZone,
  notice = null,
}: {
  params: TenantParams;
  /** Null when the member may not manage connections (Owner and Admin only). */
  initial: McpConnectionView[] | null;
  timeZone: string;
  /** How a sign-in just came back (D-300), or null. */
  notice?: SignInNotice | null;
}) {
  const [connections, setConnections] = useState(initial);
  const [shownNotice, setShownNotice] = useState(notice);
  // The notice is shown once: a reload of the page does not show it again.
  useEffect(() => {
    if (!notice) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('signin');
    url.searchParams.delete('connection');
    window.history.replaceState(window.history.state, '', url.toString());
  }, [notice]);
  const [adding, setAdding] = useState(false);
  const [addCount, setAddCount] = useState(0);
  const [editing, setEditing] = useState<McpConnectionView | null>(null);
  const [editCount, setEditCount] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<McpConnectionView | null>(null);
  const [typed, setTyped] = useState('');
  const [typedInvalid, setTypedInvalid] = useState(false);
  const typedId = useId();
  /** The tool whose policies sheet is open (D-228), by connection and tool name. */
  const [policiesOf, setPoliciesOf] = useState<{ connectionId: string; tool: string } | null>(null);
  const [policiesCount, setPoliciesCount] = useState(0);

  if (!connections) {
    return (
      <EmptyState
        icon={ShieldAlert}
        headingLevel={2}
        title="Only owners and admins can manage connections"
        description="Ask an owner or admin of your organisation to connect an MCP server for you."
      />
    );
  }

  const replace = (next: McpConnectionView) =>
    setConnections((list) => {
      const rest = (list ?? []).filter((c) => c.id !== next.id);
      return [...rest, next].sort((a, b) => a.name.localeCompare(b.name));
    });

  async function test(connection: McpConnectionView) {
    setBusy(`test:${connection.id}`);
    const result = await testMcpConnectionAction(params, connection.id);
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not sync the connection', { description: result.error });
      return;
    }
    replace(result.value.connection);
    if (result.value.ok) toast.success(result.value.message);
    else toast.error('Connection failed', { description: result.value.message });
  }

  async function signIn(connection: McpConnectionView) {
    setBusy(`signin:${connection.id}`);
    setShownNotice(null);
    const result = await beginMcpSignInAction(params, connection.id);
    if (!result.ok) {
      setBusy(null);
      toast.error('Could not start the sign-in', { description: result.error });
      return;
    }
    // On the way to the authorisation server: keep the buttons disabled.
    if (followSignIn(result.value)) return;
    setBusy(null);
    replace(result.value.connection);
    toast.error('Could not start the sign-in', { description: result.value.message });
  }

  async function changeTool(
    connection: McpConnectionView,
    tool: McpToolView,
    input: ToolChange,
    done: string,
  ) {
    setBusy(`tool:${connection.id}:${tool.name}`);
    const result = await updateMcpToolAction(params, connection.id, tool.name, input);
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not change the tool', { description: result.error });
      return;
    }
    replace(result.value);
    toast.success(done, { description: 'Recorded on the ledger.' });
  }

  async function remove(connection: McpConnectionView) {
    setBusy(`delete:${connection.id}`);
    const result = await deleteMcpConnectionAction(params, connection.id);
    setBusy(null);
    setDeleting(null);
    if (!result.ok) {
      toast.error('Could not delete the connection', { description: result.error });
      return;
    }
    setConnections((list) => (list ?? []).filter((c) => c.id !== connection.id));
    toast.success(`${connection.name} deleted`, { description: 'Recorded on the ledger.' });
  }

  const policiesTool = policiesOf
    ? connections
        .find((c) => c.id === policiesOf.connectionId)
        ?.tools.find((t) => t.name === policiesOf.tool && t.enabled)
    : undefined;

  const enabledCount = (c: McpConnectionView) => c.tools.filter((t) => t.enabled).length;
  const needsTyping = deleting !== null && enabledCount(deleting) > 0;
  const typedMatches = deleting !== null && typed === deleting.name;

  function confirmDelete() {
    if (!deleting) return;
    if (needsTyping && !typedMatches) {
      setTypedInvalid(true);
      document.getElementById(typedId)?.focus();
      return;
    }
    void remove(deleting);
  }

  const noticeCopy = shownNotice ? SIGN_IN_NOTICES[shownNotice] : null;

  return (
    <BrowseProvider
      noun={{ one: 'connection', other: 'connections' }}
      placeholder="Search by name, address, prefix or tool"
      initial={{ mcp: (initial ?? []).map(mcpConnectionEntry) }}
    >
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
        {noticeCopy ? (
          <Alert variant={noticeCopy.variant} role="status">
            {noticeCopy.variant === 'success' ? (
              <CircleCheck aria-hidden="true" />
            ) : noticeCopy.variant === 'danger' ? (
              <CircleX aria-hidden="true" />
            ) : (
              <Info aria-hidden="true" />
            )}
            <AlertTitle>{noticeCopy.title}</AlertTitle>
            <AlertDescription>{noticeCopy.description}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <p className="min-w-0 max-w-[640px] text-[13.5px] text-muted-foreground">
            Connect other systems’ MCP servers. Each tool you enable becomes a contract that agents
            and flows call through the gateway, with its risk tier and the ledger.
          </p>
          <Button
            type="button"
            onClick={() => {
              setAddCount((n) => n + 1);
              setAdding(true);
            }}
          >
            <Plus aria-hidden="true" />
            Add connection
          </Button>
        </div>

        {connections.length === 0 ? (
          <EmptyState
            icon={Plug}
            headingLevel={2}
            title="No connections yet"
            description="Add a remote MCP server, for example your property management system, to let agents and flows use its tools."
          />
        ) : (
          <>
            <BrowseEntries source="mcp" entries={connections.map(mcpConnectionEntry)} />
            <BrowseToolbar />
            <BrowseNoMatches />
            <BrowseList
              items={connections}
              idOf={(connection) => connection.id}
              className="rounded-[14px] border border-border bg-card px-4 py-4 sm:px-5"
            >
              {(connection) => {
                const status = statusOf(connection);
                const signInFirst = needsSignIn(connection);
                const on = enabledCount(connection);
                const toolWord = connection.tools.length === 1 ? 'tool' : 'tools';
                return (
                  <BrowseRow
                    key={connection.id}
                    id={connection.id}
                    headingId={`conn-${connection.id}`}
                    headingLevel={2}
                    title={connection.name}
                    badge={<StatusBadge status={status.status} label={status.label} />}
                    summary={[
                      `${connection.prefix}.*`,
                      connection.tools.length === 0
                        ? 'No tools yet'
                        : `${on} of ${connection.tools.length} ${toolWord} on`,
                      connection.lastTestedAt
                        ? `Last synced ${formatTime(connection.lastTestedAt, timeZone)}`
                        : 'Not synced yet',
                    ].join(' · ')}
                    actions={
                      <OverflowActions
                        label={`More actions for ${connection.name}`}
                        actions={
                          [
                            signInFirst
                              ? {
                                  key: 'signin',
                                  label: connection.status === 'failed' ? 'Reconnect' : 'Sign in',
                                  icon: LogIn,
                                  tone: 'primary',
                                  disabled: busy !== null,
                                  busy: busy === `signin:${connection.id}`,
                                  onSelect: () => void signIn(connection),
                                  ariaLabel: `${connection.status === 'failed' ? 'Reconnect' : 'Sign in to'} ${connection.name}`,
                                }
                              : {
                                  key: 'sync',
                                  label: 'Sync now',
                                  icon: RefreshCw,
                                  disabled: busy !== null,
                                  busy: busy === `test:${connection.id}`,
                                  onSelect: () => void test(connection),
                                  ariaLabel: `Sync now: ${connection.name}`,
                                },
                            {
                              key: 'edit',
                              label: 'Edit',
                              icon: Pencil,
                              disabled: busy !== null,
                              onSelect: () => {
                                setEditCount((n) => n + 1);
                                setEditing(connection);
                              },
                              ariaLabel: `Edit ${connection.name}`,
                            },
                            {
                              key: 'delete',
                              label: 'Delete',
                              icon: Trash2,
                              tone: 'destructive',
                              disabled: busy !== null,
                              onSelect: () => {
                                setTyped('');
                                setTypedInvalid(false);
                                setDeleting(connection);
                              },
                              ariaLabel: `Delete ${connection.name}`,
                            },
                          ] satisfies OverflowAction[]
                        }
                      />
                    }
                  >
                    <p className="break-all font-mono text-[12.5px] text-muted-foreground">
                      {connection.url}
                    </p>
                    <p className="text-[12.5px] text-muted-foreground">
                      {MCP_AUTH_LABELS[connection.authKind]}
                      {connection.serverName
                        ? ` · ${connection.serverName}${connection.serverVersion ? ` ${connection.serverVersion}` : ''}`
                        : ''}
                    </p>
                    {connection.status === 'failed' && connection.lastError ? (
                      <Alert variant="danger">
                        <AlertDescription>{connection.lastError}</AlertDescription>
                      </Alert>
                    ) : null}
                    {connection.tools.length === 0 ? (
                      <p className="text-[13px] text-muted-foreground">
                        {signInFirst
                          ? 'No tools yet. Sign in to the server to list them.'
                          : 'No tools yet. Sync the connection to list them.'}
                      </p>
                    ) : (
                      <ConnectionTools
                        connection={connection}
                        disabled={busy !== null}
                        busyTool={
                          busy?.startsWith(`tool:${connection.id}:`)
                            ? busy.slice(`tool:${connection.id}:`.length)
                            : null
                        }
                        onChange={(tool, input, done) =>
                          void changeTool(connection, tool, input, done)
                        }
                        onPolicies={(tool) => {
                          setPoliciesCount((n) => n + 1);
                          setPoliciesOf({ connectionId: connection.id, tool: tool.name });
                        }}
                      />
                    )}
                  </BrowseRow>
                );
              }}
            </BrowseList>
          </>
        )}

        <AddConnectionDialog
          key={`add-${addCount}`}
          open={adding}
          onOpenChange={setAdding}
          params={params}
          onAdded={(connection) => {
            replace(connection);
            setAdding(false);
          }}
        />

        {policiesOf && policiesTool ? (
          <ToolPoliciesSheet
            key={`${policiesOf.connectionId}:${policiesOf.tool}:${policiesCount}`}
            params={params}
            tool={policiesTool}
            open
            onClose={() => setPoliciesOf(null)}
            onSaved={(connection) => {
              replace(connection);
              setPoliciesOf(null);
            }}
          />
        ) : null}

        {editing ? (
          <EditConnectionDialog
            key={`${editing.id}:${editCount}`}
            connection={editing}
            open={editing !== null}
            onClose={() => setEditing(null)}
            params={params}
            onSaved={(connection) => {
              replace(connection);
              setEditing(null);
            }}
          />
        ) : null}

        <ConfirmDialog
          open={deleting !== null}
          onOpenChange={(open) => !open && setDeleting(null)}
          busy={busy !== null}
          title={deleting ? `Delete ${deleting.name}?` : 'Delete connection?'}
          description={
            deleting
              ? enabledCount(deleting) > 0
                ? `Its ${enabledCount(deleting)} enabled ${enabledCount(deleting) === 1 ? 'tool becomes a deprecated contract' : 'tools become deprecated contracts'}, so agents and flows that call them will fail. The stored credentials are deleted.`
                : 'The stored credentials are deleted. No tools are enabled, so no agent or flow is affected.'
              : ''
          }
          confirm="Delete connection"
          destructive
          confirmDisabled={needsTyping && !typedMatches}
          onConfirm={confirmDelete}
        >
          {needsTyping && deleting ? (
            <form
              className="grid gap-1.5"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                confirmDelete();
              }}
            >
              <Label htmlFor={typedId}>
                Type <span className="font-mono">{deleting.name}</span> to confirm
              </Label>
              <Input
                id={typedId}
                autoComplete="off"
                value={typed}
                onChange={(event) => {
                  setTyped(event.target.value);
                  setTypedInvalid(false);
                }}
                aria-invalid={typedInvalid ? true : undefined}
                aria-describedby={typedInvalid ? `${typedId}-error` : undefined}
              />
              <FieldError
                id={`${typedId}-error`}
                message={typedInvalid ? 'Type the connection name exactly to confirm.' : undefined}
              />
            </form>
          ) : null}
        </ConfirmDialog>
      </div>
    </BrowseProvider>
  );
}

type Fields = Record<string, string>;

/** A labelled text input with its hint and error, for the connection dialogs. */
function TextField({
  formId,
  name,
  label,
  errors,
  onEdit,
  type = 'text',
  placeholder,
  hint,
  mono = false,
  defaultValue,
}: {
  formId: string;
  name: string;
  label: string;
  errors: Fields;
  onEdit: (name: string) => void;
  type?: string;
  placeholder?: string;
  hint?: string;
  mono?: boolean;
  defaultValue?: string;
}) {
  const inputId = `${formId}-${name}`;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const described = [hint ? hintId : null, errors[name] ? errorId : null].filter(Boolean).join(' ');
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      <Input
        id={inputId}
        name={name}
        type={type}
        autoComplete="off"
        placeholder={placeholder}
        defaultValue={defaultValue}
        className={mono ? 'font-mono' : undefined}
        aria-invalid={errors[name] ? true : undefined}
        aria-describedby={described || undefined}
        onChange={() => onEdit(name)}
      />
      {hint ? (
        <p id={hintId} className="text-[12.5px] text-muted-foreground">
          {hint}
        </p>
      ) : null}
      <FieldError id={errorId} message={errors[name]} />
    </div>
  );
}

/** Field errors from a failed action; `kind` (a refused change of kind) goes to the form alert. */
function splitErrors(result: { error: string; fields?: Fields }): {
  fields: Fields;
  form: string | null;
} {
  const { kind, form, ...fields } = result.fields ?? {};
  const formMessage = kind ?? form ?? (Object.keys(fields).length === 0 ? result.error : null);
  return { fields, form: formMessage };
}

function credentialsFrom(kind: McpAuthKind, data: FormData) {
  const text = (name: string) => String(data.get(name) ?? '');
  if (kind === 'bearer') return { kind, token: text('token') };
  if (kind === 'oauth_authorization_code') {
    return {
      kind,
      clientId: text('clientId'),
      clientSecret: text('clientSecret'),
      scope: text('scope'),
    };
  }
  if (kind === 'oauth_client_credentials') {
    return {
      kind,
      tokenUrl: text('tokenUrl'),
      clientId: text('clientId'),
      clientSecret: text('clientSecret'),
      ...(text('scope').trim() ? { scope: text('scope').trim() } : {}),
    };
  }
  return { kind };
}

function CredentialFields({
  kind,
  formId,
  errors,
  onEdit,
  hint,
  tokenLabel,
}: {
  kind: McpAuthKind;
  formId: string;
  errors: Fields;
  onEdit: (name: string) => void;
  hint: string;
  tokenLabel: string;
}) {
  const common = { formId, errors, onEdit };
  if (kind === 'bearer') {
    return <TextField {...common} name="token" label={tokenLabel} type="password" hint={hint} />;
  }
  if (kind === 'oauth_authorization_code') {
    return (
      <>
        <p className="text-[13px] text-muted-foreground">
          You sign in at the server’s own sign-in page next. Leave the client ID empty and Weir
          registers itself with the server, if the server allows it.
        </p>
        <TextField {...common} name="clientId" label="Client ID (optional)" mono />
        <TextField
          {...common}
          name="clientSecret"
          label="Client secret (optional)"
          type="password"
          hint={hint}
        />
        <TextField
          {...common}
          name="scope"
          label="Scope (optional)"
          mono
          hint="Leave empty to ask for what the server needs."
        />
      </>
    );
  }
  if (kind === 'oauth_client_credentials') {
    return (
      <>
        <TextField
          {...common}
          name="tokenUrl"
          label="Token URL"
          type="url"
          mono
          placeholder="https://auth.example.com/oauth/token"
        />
        <TextField {...common} name="clientId" label="Client ID" mono />
        <TextField
          {...common}
          name="clientSecret"
          label="Client secret"
          type="password"
          hint={hint}
        />
        <TextField {...common} name="scope" label="Scope (optional)" mono />
      </>
    );
  }
  return null;
}

export function AddConnectionDialog({
  open,
  onOpenChange,
  params,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  onAdded: (connection: McpConnectionView) => void;
}) {
  const id = useId();
  const formId = `${id}-form`;
  const [kind, setKind] = useState<McpAuthKind>('bearer');
  const [errors, setErrors] = useState<Fields>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clear = (name: string) =>
    setErrors((current) => {
      if (!current[name]) return current;
      const { [name]: _cleared, ...rest } = current;
      return rest;
    });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? '');
    setBusy(true);
    const result = await createMcpConnectionAction(params, {
      name: text('name'),
      prefix: text('prefix'),
      url: text('url'),
      auth: credentialsFrom(kind, data),
    });
    setBusy(false);
    if (!result.ok) {
      const split = splitErrors(result);
      setErrors(split.fields);
      setFormError(split.form);
      focusFirstInvalid(formId);
      return;
    }
    setErrors({});
    setFormError(null);
    // OAuth (sign in): on to the authorisation server; the callback brings the admin back.
    if (followSignIn(result.value)) {
      setBusy(true);
      return;
    }
    onAdded(result.value.connection);
    if (result.value.ok) toast.success('Connection added', { description: result.value.message });
    else if (kind === 'oauth_authorization_code')
      toast.error('Connection added, but the sign-in could not start', {
        description: result.value.message,
      });
    else
      toast.error('Connection added, but the test failed', { description: result.value.message });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add connection</DialogTitle>
          <DialogDescription>
            A remote MCP server over Streamable HTTP. We test it straight away and list its tools;
            none are enabled until you enable them.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} className="grid gap-3" onSubmit={(e) => void submit(e)} noValidate>
          <TextField
            formId={formId}
            errors={errors}
            onEdit={clear}
            name="name"
            label="Name"
            placeholder="Property management system"
          />
          <TextField
            formId={formId}
            errors={errors}
            onEdit={clear}
            name="prefix"
            label="Contract prefix"
            placeholder="pms"
            mono
            hint="Tools become contracts named prefix.tool, for example pms.get_availability."
          />
          <TextField
            formId={formId}
            errors={errors}
            onEdit={clear}
            name="url"
            label="Server URL"
            type="url"
            placeholder="https://mcp.example.com/mcp"
            mono
            hint="Public https addresses only."
          />
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-kind`}>Authentication</Label>
            <Select
              value={kind}
              onValueChange={(value) => {
                setKind(value as McpAuthKind);
                setFormError(null);
              }}
            >
              <SelectTrigger id={`${id}-kind`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MCP_AUTH_KINDS.map((k) => (
                  <SelectItem key={k} value={k}>
                    {MCP_AUTH_LABELS[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <CredentialFields
            kind={kind}
            formId={formId}
            errors={errors}
            onEdit={clear}
            hint={STORED_HINT}
            tokenLabel="Token"
          />
          {formError ? (
            <Alert variant="danger">
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {kind === 'oauth_authorization_code' ? 'Add and sign in' : 'Add and test'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReadOnlyValue({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-[12.5px] text-muted-foreground">{label}</dt>
      <dd className={mono ? 'break-all font-mono text-[13px]' : 'text-[13.5px]'}>{value}</dd>
    </div>
  );
}

function EditConnectionDialog({
  connection,
  open,
  onClose,
  params,
  onSaved,
}: {
  connection: McpConnectionView;
  open: boolean;
  onClose: () => void;
  params: TenantParams;
  onSaved: (connection: McpConnectionView) => void;
}) {
  const id = useId();
  const formId = `${id}-form`;
  const kind = connection.authKind;
  const [replacing, setReplacing] = useState(false);
  const [errors, setErrors] = useState<Fields>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clear = (name: string) =>
    setErrors((current) => {
      if (!current[name]) return current;
      const { [name]: _cleared, ...rest } = current;
      return rest;
    });

  function report(value: McpSaveResult) {
    if (followSignIn(value)) {
      setBusy(true);
      return;
    }
    onSaved(value.connection);
    if (!replacing) {
      toast.success('Connection updated', { description: 'Recorded on the ledger.' });
    } else if (value.ok) {
      toast.success(value.message);
    } else {
      toast.error('Credentials saved, but the test failed', { description: value.message });
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name') ?? '').trim();
    const renamed = name !== connection.name;
    if (!renamed && !replacing) {
      toast('No changes to save');
      onClose();
      return;
    }
    setBusy(true);
    const result = await updateMcpConnectionAction(params, connection.id, {
      ...(renamed ? { name } : {}),
      ...(replacing ? { auth: credentialsFrom(kind, data) } : {}),
    });
    setBusy(false);
    if (!result.ok) {
      const split = splitErrors(result);
      setErrors(split.fields);
      setFormError(split.form);
      focusFirstInvalid(formId);
      return;
    }
    report(result.value);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit connection</DialogTitle>
          <DialogDescription>
            Rename the connection or replace its credentials. The server URL and contract prefix are
            fixed because the tools’ contracts are named after them; add a new connection to change
            them.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} className="grid gap-3" onSubmit={(e) => void submit(e)} noValidate>
          <TextField
            formId={formId}
            errors={errors}
            onEdit={clear}
            name="name"
            label="Name"
            defaultValue={connection.name}
          />
          <dl className="grid gap-3">
            <ReadOnlyValue label="Server URL" value={connection.url} mono />
            <ReadOnlyValue label="Contract prefix" value={`${connection.prefix}.*`} mono />
            <ReadOnlyValue label="Authentication" value={MCP_AUTH_LABELS[kind]} />
          </dl>
          {kind === 'none' ? (
            <p className="text-[13px] text-muted-foreground">
              This connection does not use authentication.
            </p>
          ) : (
            <>
              <div className="flex items-center gap-2">
                <Switch
                  id={`${id}-replace`}
                  checked={replacing}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    setReplacing(checked);
                    setFormError(null);
                    if (!checked) setErrors(({ name }) => (name ? { name } : {}));
                  }}
                />
                <Label htmlFor={`${id}-replace`}>Replace credentials</Label>
              </div>
              {replacing ? (
                <CredentialFields
                  kind={kind}
                  formId={formId}
                  errors={errors}
                  onEdit={clear}
                  hint="Stored encrypted and never shown again. The old credentials stop being used when you save."
                  tokenLabel="New token"
                />
              ) : null}
            </>
          )}
          {formError ? (
            <Alert variant="danger">
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {!replacing
              ? 'Save'
              : kind === 'oauth_authorization_code'
                ? 'Save and sign in'
                : 'Save and test'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
