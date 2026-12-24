'use client';

// Settings > Integrations (D-338), HubSpot card (D-218): the workspace's HubSpot accounts. D-356:
// Connect opens the guided set-up (hubspot-setup-dialog.tsx); a "Connect with HubSpot" install
// reads no inbox until its set-up is finished, which the card says and offers. Edit (name, reply-as, inboxes, switches, replace the token),
// Pause and Resume, and Disconnect. The token is sealed by the vault and never comes back; the
// browser only holds what the person pasted until the dialog closes. Each account says what flow
// message steps can send through it (D-237), and Edit turns on instant delivery through HubSpot
// webhooks (D-238): the webhook URL, the steps in HubSpot and the app's client secret, which is
// sealed like the token. D-242: "Connect with HubSpot" (shown when the HubSpot app is set up on
// this Weir) sends the person to HubSpot and back; each connection says how it signs in. D-243:
// each connection lists its CRM actions, which become connector contracts when turned on. D-313:
// a connection made with HubSpot gets instant delivery through Weir's HubSpot app and says so, and
// Edit has the switch that lets HubSpot workflows create Weir events ("Create Weir event").

import {
  HUBSPOT_AUTH_KIND_LABELS,
  type HubspotConnectionView,
  type HubspotTokenInspection,
  INTEGRATION_COPY,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  StatusBadge,
  Switch,
  toast,
} from '@weir/ui';
import {
  BadgeCheck,
  CircleCheck,
  CircleX,
  Clock,
  Copy,
  KeyRound,
  Link2,
  ListChecks,
  Loader2,
  MessagesSquare,
  Pause,
  Pencil,
  Play,
  Plus,
  Send,
  Trash2,
  TriangleAlert,
  Workflow,
  Zap,
} from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import {
  deleteHubspotConnectionAction,
  hubspotConnectionOptionsAction,
  startHubspotInstallAction,
  updateHubspotConnectionAction,
} from '../../../../../actions/integrations';
import { Ago } from '../../../../../components/ago';
import {
  BrowseList,
  BrowseRow,
  useBrowse,
  useBrowseEntries,
} from '../../../../../components/browse/browse';
import {
  type OverflowAction,
  OverflowActions,
} from '../../../../../components/overflow/overflow-actions';
import { hubspotEntry } from '../../../../../lib/developers/browse-entries';
import {
  confirmsAllInboxes,
  HUBSPOT_SETUP_COPY,
  setupUnfinished,
} from '../../../../../lib/developers/hubspot-setup';
import {
  type HubspotInstallNotice,
  hubspotChanges,
  hubspotDisconnectDescription,
  hubspotStatusBadge,
  hubspotWebhookUrl,
  INTEGRATIONS_COPY,
  inboxSummary,
  sendChannelSummary,
  splitErrors,
} from '../../../../../lib/developers/integrations';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { copyText } from '../../contracts/[id]/copy';
import { HubspotActionsSection } from './hubspot-actions';
import { AccountLine, InboxScopeField, ReplyAsField } from './hubspot-fields';
import { HubspotSetupDialog, type HubspotSetupTarget } from './hubspot-setup-dialog';
import {
  type FieldErrors,
  FormAlert,
  focusFirstInvalid,
  SwitchField,
  TextField,
  withoutError,
} from './integration-form';

const COPY = INTEGRATIONS_COPY.hubspot;
const HOOKS = COPY.webhooks;
const OAUTH = COPY.oauth;
const APP = COPY.app;
const RULES = INTEGRATION_COPY;
const UNFINISHED = HUBSPOT_SETUP_COPY.unfinished;
const FIELDS = ['name', 'token', 'replyAs', 'inboxIds', 'appSecret'] as const;

type Pending = { kind: 'pause' | 'disconnect'; connection: HubspotConnectionView } | null;
type Editing = { connection: HubspotConnectionView; replaceToken: boolean } | null;

export function HubspotCard({
  params,
  initial,
  hooksBaseUrl,
  oauthAvailable,
  installNotice,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  initial: HubspotConnectionView[];
  /** Origin of the webhook URLs HubSpot calls (D-238). */
  hooksBaseUrl: string;
  /** D-242: the HubSpot app is set up on this Weir, so "Connect with HubSpot" is shown. */
  oauthAvailable: boolean;
  /** D-242: how "Connect with HubSpot" went, when the person has just come back from it. */
  installNotice: HubspotInstallNotice | null;
  timeZone: string;
  renderedAt: number;
}) {
  const ids = useId();
  const [connections, setConnections] = useState(initial);
  const [now, setNow] = useState(renderedAt);
  // D-356: the guided set-up, for a new account or to finish a "Connect with HubSpot" install.
  const [setup, setSetup] = useState<HubspotSetupTarget | null>(() => {
    if (installNotice?.kind !== 'connected') return null;
    const installed = initial.find((c) => c.id === installNotice.connectionId);
    return installed && setupUnfinished(installed)
      ? { mode: 'finish', connection: installed }
      : null;
  });
  const [setupCount, setSetupCount] = useState(0);
  const [editing, setEditing] = useState<Editing>(null);
  const [editCount, setEditCount] = useState(0);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState(installNotice);

  // The notice is said once: a reload or a shared link does not say it again.
  useEffect(() => {
    if (!installNotice) return;
    const url = new URL(window.location.href);
    for (const key of ['hubspot', 'reason', 'connection']) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
  }, [installNotice]);

  /** "Connect with HubSpot": the server seals the state in a cookie; the browser goes to HubSpot. */
  async function install() {
    setBusy('install');
    const result = await startHubspotInstallAction(params);
    if (!result.ok) {
      setBusy(null);
      toast.error('Could not start connecting HubSpot', { description: result.error });
      return;
    }
    window.location.assign(result.value.url);
  }

  /** Puts a changed connection in its place (new ones last, as the server orders them). */
  const replace = (next: HubspotConnectionView) => {
    setConnections((list) =>
      list.some((c) => c.id === next.id)
        ? list.map((c) => (c.id === next.id ? next : c))
        : [...list, next],
    );
    setNow(Date.now());
  };

  const openSetup = (next: HubspotSetupTarget) => {
    setSetupCount((n) => n + 1);
    setSetup(next);
  };

  const edit = (connection: HubspotConnectionView, replaceToken: boolean) => {
    setEditCount((n) => n + 1);
    setEditing({ connection, replaceToken });
  };

  async function setStatus(connection: HubspotConnectionView, status: 'active' | 'paused') {
    setBusy(`status:${connection.id}`);
    const result = await updateHubspotConnectionAction(params, connection.id, { status });
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error(status === 'paused' ? 'Could not pause it' : 'Could not resume it', {
        description: result.error,
      });
      return;
    }
    replace(result.value);
    if (status === 'paused') {
      toast.success(`${connection.name} paused`, { description: 'Recorded on the ledger.' });
    } else {
      toast.success(`${connection.name} resumed`, {
        description: 'Weir reads new messages from now on.',
      });
    }
  }

  async function disconnect(connection: HubspotConnectionView) {
    setBusy(`delete:${connection.id}`);
    const result = await deleteHubspotConnectionAction(params, connection.id);
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error('Could not disconnect it', { description: result.error });
      return;
    }
    setConnections((list) => list.filter((c) => c.id !== connection.id));
    toast.success(`${connection.name} disconnected`, {
      description: result.value.revoked
        ? 'HubSpot was asked to forget Weir’s access. Recorded on the ledger.'
        : 'Recorded on the ledger.',
    });
  }

  useBrowseEntries('hubspot', connections.map(hubspotEntry));
  const { sourceShown } = useBrowse();
  if (!sourceShown('hubspot')) return null;

  return (
    <Card role="region" aria-labelledby={`${ids}-title`}>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2 id={`${ids}-title`}>{COPY.title}</h2>
          </CardTitle>
          <CardDescription>{COPY.description}</CardDescription>
        </div>
        {/* Once a HubSpot account is connected, the connect buttons go: a failed connection has its
            own "Connect with HubSpot again" or "Replace the token", and Edit can switch how it
            signs in (D-313). */}
        {connections.length === 0 ? (
          <CardAction className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() => openSetup({ mode: 'new' })}
            >
              <Plus aria-hidden="true" />
              {COPY.connect}
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="grid gap-4">
        {notice ? (
          <Alert variant={notice.kind === 'failed' ? 'danger' : 'success'} role="status">
            {notice.kind === 'failed' ? (
              <CircleX aria-hidden="true" />
            ) : (
              <CircleCheck aria-hidden="true" />
            )}
            <AlertDescription>
              <span className="font-medium">
                {notice.kind === 'failed'
                  ? OAUTH.failed
                  : notice.kind === 'connected'
                    ? OAUTH.connected
                    : OAUTH.reconnected}
              </span>{' '}
              {notice.kind === 'failed'
                ? notice.message
                : notice.kind === 'connected'
                  ? OAUTH.connectedDescription
                  : OAUTH.reconnectedDescription}
            </AlertDescription>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="col-start-2 justify-self-start"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </Button>
          </Alert>
        ) : null}
        {connections.length === 0 ? (
          <EmptyState
            icon={MessagesSquare}
            headingLevel={3}
            title={COPY.empty.title}
            description={oauthAvailable ? OAUTH.emptyDescription : COPY.empty.description}
          />
        ) : (
          <BrowseList items={connections} idOf={(connection) => connection.id}>
            {(connection) => {
              const badge = hubspotStatusBadge(connection.status);
              const failed = connection.status === 'failed';
              const disabled = busy !== null;
              const oauth = connection.authKind === 'oauth';
              const unfinished = setupUnfinished(connection);
              return (
                <BrowseRow
                  key={connection.id}
                  id={connection.id}
                  data-hubspot-connection-id={connection.id}
                  headingId={`${ids}-${connection.id}`}
                  title={connection.name}
                  badge={
                    unfinished && !failed ? (
                      <StatusBadge status="not_set_up" label={UNFINISHED.badge} />
                    ) : (
                      <StatusBadge status={badge.status} label={badge.label} />
                    )
                  }
                  summary={
                    <>
                      HubSpot account <span className="font-mono">{connection.portalId}</span> ·{' '}
                      {inboxSummary(connection)} ·{' '}
                      {connection.lastPolledAt ? (
                        <Ago
                          iso={connection.lastPolledAt}
                          now={now}
                          timeZone={timeZone}
                          prefix="Last checked "
                        />
                      ) : (
                        'Not checked yet'
                      )}
                    </>
                  }
                  actions={
                    <OverflowActions
                      label={`More actions for ${connection.name}`}
                      actions={
                        [
                          ...(unfinished
                            ? [
                                {
                                  key: 'setup',
                                  label: UNFINISHED.action,
                                  icon: ListChecks,
                                  tone: 'primary' as const,
                                  disabled,
                                  onSelect: () => openSetup({ mode: 'finish', connection }),
                                  ariaLabel: `Finish setting up ${connection.name}`,
                                },
                              ]
                            : []),
                          ...(failed && oauth && oauthAvailable
                            ? [
                                {
                                  key: 'reconnect',
                                  label: OAUTH.reconnect,
                                  icon: Link2,
                                  tone: 'primary' as const,
                                  disabled,
                                  onSelect: () => void install(),
                                  ariaLabel: `Connect ${connection.name} with HubSpot again`,
                                },
                              ]
                            : failed
                              ? [
                                  {
                                    key: 'token',
                                    label: 'Replace token',
                                    icon: KeyRound,
                                    tone: 'primary' as const,
                                    disabled,
                                    onSelect: () => edit(connection, true),
                                    ariaLabel: `Replace the token of ${connection.name}`,
                                  },
                                ]
                              : []),
                          {
                            key: 'edit',
                            label: 'Edit',
                            icon: Pencil,
                            disabled,
                            onSelect: () => edit(connection, false),
                            ariaLabel: `Edit ${connection.name}`,
                          },
                          ...(connection.status === 'active'
                            ? [
                                {
                                  key: 'pause',
                                  label: 'Pause',
                                  icon: Pause,
                                  disabled,
                                  onSelect: () => setPending({ kind: 'pause', connection }),
                                  ariaLabel: `Pause ${connection.name}`,
                                },
                              ]
                            : connection.status === 'paused'
                              ? [
                                  {
                                    key: 'resume',
                                    label: 'Resume',
                                    icon: Play,
                                    disabled,
                                    busy: busy === `status:${connection.id}`,
                                    onSelect: () => void setStatus(connection, 'active'),
                                    ariaLabel: `Resume ${connection.name}`,
                                  },
                                ]
                              : []),
                          {
                            key: 'disconnect',
                            label: 'Disconnect',
                            icon: Trash2,
                            tone: 'destructive',
                            disabled,
                            onSelect: () => setPending({ kind: 'disconnect', connection }),
                            ariaLabel: `Disconnect ${connection.name}`,
                          },
                        ] satisfies OverflowAction[]
                      }
                    />
                  }
                >
                  <div className="grid min-w-0 gap-1">
                    <p className="text-[12.5px] text-muted-foreground">
                      Replies as {connection.replyAsName}
                    </p>
                    <p className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground">
                      {oauth ? (
                        <BadgeCheck aria-hidden="true" className="size-3.5" />
                      ) : (
                        <KeyRound aria-hidden="true" className="size-3.5" />
                      )}
                      {HUBSPOT_AUTH_KIND_LABELS[connection.authKind]}
                    </p>
                    <p className="text-[12.5px] text-muted-foreground">
                      {connection.tickets
                        ? 'New tickets raise an event'
                        : 'New tickets raise no event'}{' '}
                      ·{' '}
                      {connection.handoff
                        ? 'Stops when a person replies'
                        : 'Keeps answering after a person replies'}
                    </p>
                    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <Send aria-hidden="true" className="size-3.5" />
                        {sendChannelSummary(connection)}
                      </span>
                      {connection.webhooks ? (
                        <span className="inline-flex items-center gap-1">
                          <Zap aria-hidden="true" className="size-3.5 text-success" />
                          {HOOKS.on}
                          {' · '}
                          {connection.lastWebhookAt ? (
                            <Ago
                              iso={connection.lastWebhookAt}
                              now={now}
                              timeZone={timeZone}
                              prefix="Last call from HubSpot "
                            />
                          ) : (
                            HOOKS.noCallYet
                          )}
                        </span>
                      ) : oauth ? (
                        <span className="inline-flex items-center gap-1">
                          <Zap aria-hidden="true" className="size-3.5 text-success" />
                          {APP.instant}
                          {' · '}
                          {connection.lastWebhookAt ? (
                            <Ago
                              iso={connection.lastWebhookAt}
                              now={now}
                              timeZone={timeZone}
                              prefix="Last call from HubSpot "
                            />
                          ) : (
                            APP.noCallYet
                          )}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          <Clock aria-hidden="true" className="size-3.5" />
                          {HOOKS.off}
                        </span>
                      )}
                    </p>
                    {oauth ? (
                      <p className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground">
                        <Workflow aria-hidden="true" className="size-3.5" />
                        {connection.workflowActions ? (
                          connection.lastWorkflowActionAt ? (
                            <>
                              {APP.workflowOn}
                              {' · '}
                              <Ago
                                iso={connection.lastWorkflowActionAt}
                                now={now}
                                timeZone={timeZone}
                                prefix="Last used "
                              />
                            </>
                          ) : (
                            APP.workflowUnused
                          )
                        ) : (
                          APP.workflowOff
                        )}
                      </p>
                    ) : null}
                  </div>
                  {unfinished ? (
                    <Alert variant="warning">
                      <TriangleAlert aria-hidden="true" />
                      <AlertDescription>{UNFINISHED.description}</AlertDescription>
                      <Button
                        type="button"
                        size="sm"
                        className="col-start-2 justify-self-start"
                        disabled={disabled}
                        onClick={() => openSetup({ mode: 'finish', connection })}
                      >
                        <ListChecks aria-hidden="true" />
                        {UNFINISHED.action}
                      </Button>
                    </Alert>
                  ) : null}
                  {connection.lastError ? (
                    <Alert variant={failed ? 'danger' : 'warning'}>
                      {failed ? (
                        <CircleX aria-hidden="true" />
                      ) : (
                        <TriangleAlert aria-hidden="true" />
                      )}
                      <AlertDescription>{connection.lastError}</AlertDescription>
                    </Alert>
                  ) : null}
                  <HubspotActionsSection
                    params={params}
                    connection={connection}
                    disabled={disabled}
                    onChanged={replace}
                  />
                </BrowseRow>
              );
            }}
          </BrowseList>
        )}
      </CardContent>

      {setup ? (
        <HubspotSetupDialog
          key={`setup-${setupCount}`}
          open
          onOpenChange={(open) => !open && setSetup(null)}
          params={params}
          target={setup}
          oauthAvailable={oauthAvailable}
          onDone={(connection) => {
            replace(connection);
            setNotice(null);
            setSetup(null);
          }}
        />
      ) : null}

      {editing ? (
        <EditHubspotDialog
          key={`${editing.connection.id}:${editCount}`}
          connection={editing.connection}
          replaceToken={editing.replaceToken}
          webhookUrl={hubspotWebhookUrl(hooksBaseUrl, editing.connection.id)}
          onClose={() => setEditing(null)}
          params={params}
          onSaved={(connection) => {
            replace(connection);
            setEditing(null);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={pending?.kind === 'pause'}
        onOpenChange={(open) => !open && setPending(null)}
        busy={busy !== null}
        title={`Pause ${pending?.connection.name ?? ''}?`}
        description={COPY.pauseDescription}
        confirm="Pause"
        onConfirm={() => pending && void setStatus(pending.connection, 'paused')}
      />
      <ConfirmDialog
        open={pending?.kind === 'disconnect'}
        onOpenChange={(open) => !open && setPending(null)}
        busy={busy !== null}
        title={`Disconnect ${pending?.connection.name ?? ''}?`}
        description={pending ? hubspotDisconnectDescription(pending.connection) : ''}
        confirm="Disconnect"
        destructive
        onConfirm={() => pending && void disconnect(pending.connection)}
      />
    </Card>
  );
}

type Options =
  | { state: 'loading' }
  | { state: 'ready'; inspection: HubspotTokenInspection }
  | { state: 'failed'; message: string };

/**
 * Instant delivery (D-238): the switch, and while it is on the webhook URL, the steps in HubSpot
 * and the app's client secret. The secret is never shown again once stored.
 */
function WebhooksField({
  formId,
  oauth,
  stored,
  url,
  on,
  onToggle,
  secret,
  onSecret,
  error,
  disabled,
}: {
  formId: string;
  /** D-242: the connection signs in with HubSpot, so it has no private app of its own. */
  oauth: boolean;
  /** Webhooks are on now, so a client secret is stored. */
  stored: boolean;
  url: string;
  on: boolean;
  onToggle: (on: boolean) => void;
  secret: string;
  onSecret: (value: string) => void;
  error: string | undefined;
  disabled: boolean;
}) {
  const urlId = `${formId}-webhookUrl`;
  return (
    <div className="grid gap-3 rounded-lg border p-3">
      <SwitchField
        id={`${formId}-webhooks`}
        label={oauth ? APP.privateWebhooksLabel : HOOKS.label}
        hint={oauth ? APP.privateWebhooksHint : HOOKS.hint}
        checked={on}
        disabled={disabled}
        onChange={onToggle}
      />
      {on ? (
        <>
          <div className="grid gap-1.5">
            <Label htmlFor={urlId}>{HOOKS.urlLabel}</Label>
            <div className="flex min-w-0 gap-2">
              <Input
                id={urlId}
                readOnly
                value={url}
                className="min-w-0 font-mono text-[12px]"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Copy webhook URL"
                onClick={() => void copyText(url, 'Webhook URL copied')}
              >
                <Copy aria-hidden="true" />
                Copy
              </Button>
            </div>
          </div>
          <div className="grid gap-1">
            <p className="font-medium text-sm">{HOOKS.stepsTitle}</p>
            <ol className="ml-5 grid list-decimal gap-1 text-[12.5px] text-muted-foreground">
              {HOOKS.steps.map((step, index) => (
                <li key={step}>{oauth && index === 0 ? HOOKS.oauthFirstStep : step}</li>
              ))}
            </ol>
          </div>
          <TextField
            formId={formId}
            name="appSecret"
            label={HOOKS.secretLabel}
            type="password"
            mono
            {...(stored ? { placeholder: 'Stored' } : {})}
            hint={stored ? HOOKS.secretStoredHint : HOOKS.secretHint}
            value={secret}
            error={error}
            onChange={onSecret}
          />
        </>
      ) : stored ? (
        <p className="text-[12.5px] text-muted-foreground">{HOOKS.offNote}</p>
      ) : null}
    </div>
  );
}

function EditHubspotDialog({
  connection,
  replaceToken,
  webhookUrl,
  onClose,
  params,
  onSaved,
}: {
  connection: HubspotConnectionView;
  /** Opens with the token field showing (a connection that needs attention). */
  replaceToken: boolean;
  /** The address HubSpot calls for this connection (D-238). */
  webhookUrl: string;
  onClose: () => void;
  params: TenantParams;
  onSaved: (connection: HubspotConnectionView) => void;
}) {
  const id = useId();
  const formId = `${id}-edit`;
  const [options, setOptions] = useState<Options>({ state: 'loading' });
  const [name, setName] = useState(connection.name);
  const [replyAs, setReplyAs] = useState(connection.replyAs);
  const [inboxIds, setInboxIds] = useState<string[]>(connection.inboxIds);
  const [allInboxes, setAllInboxes] = useState(connection.allInboxes);
  const [allConfirm, setAllConfirm] = useState('');
  const [tickets, setTickets] = useState(connection.tickets);
  const [handoff, setHandoff] = useState(connection.handoff);
  const [webhooks, setWebhooks] = useState(connection.webhooks);
  const [appSecret, setAppSecret] = useState('');
  const [workflowActions, setWorkflowActions] = useState(connection.workflowActions);
  const [replacing, setReplacing] = useState(replaceToken);
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clear = (field: string) => setErrors((current) => withoutError(current, field));
  const oauth = connection.authKind === 'oauth';

  // Users and inboxes are read live from HubSpot each time the dialog opens.
  useEffect(() => {
    let cancelled = false;
    void hubspotConnectionOptionsAction(params, connection.id).then((result) => {
      if (cancelled) return;
      setOptions(
        result.ok
          ? { state: 'ready', inspection: result.value }
          : { state: 'failed', message: result.error },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [params, connection.id]);

  const ready = options.state === 'ready' ? options.inspection : null;
  const replyAsGone =
    ready !== null && !ready.users.some((user) => user.actorId === connection.replyAs);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const local: FieldErrors = {};
    if (name.trim().length < 3) local.name = RULES.nameShort;
    if (replacing && token.trim() === '') local.token = RULES.hubspot.token;
    if (ready && !replyAs) local.replyAs = RULES.hubspot.replyAs;
    // D-356: no inbox never means every inbox; every inbox is confirmed by typing.
    if (ready && !allInboxes && inboxIds.length === 0) {
      local.inboxIds = RULES.hubspot.inboxesNeeded;
    }
    if (ready && allInboxes && !connection.allInboxes && !confirmsAllInboxes(allConfirm)) {
      local.inboxIds = HUBSPOT_SETUP_COPY.blocked.confirmAll;
    }
    if (webhooks && !connection.webhooks && appSecret.trim() === '') {
      local.appSecret = RULES.hubspot.appSecretNeeded;
    }
    setErrors(local);
    if (Object.keys(local).length > 0) {
      focusFirstInvalid(formId);
      return;
    }
    const changes = hubspotChanges(connection, {
      name,
      ...(ready ? { replyAs, inboxIds, allInboxes } : {}),
      tickets,
      handoff,
      ...(replacing ? { token } : {}),
      webhooks,
      appSecret,
      ...(oauth ? { workflowActions } : {}),
    });
    if (Object.keys(changes).length === 0) {
      toast('No changes to save');
      onClose();
      return;
    }
    setBusy(true);
    const result = await updateHubspotConnectionAction(params, connection.id, changes);
    setBusy(false);
    if (!result.ok) {
      const split = splitErrors(result, FIELDS);
      if (split.fields.token && !replacing) {
        // The stored token was refused while reading HubSpot: say so where the person can fix it.
        setReplacing(true);
      }
      setErrors(split.fields);
      setFormError(split.form);
      focusFirstInvalid(formId);
      return;
    }
    onSaved(result.value);
    const restarted = connection.status === 'failed' && result.value.status === 'active';
    const title = changes.token
      ? oauth
        ? 'Now using a private app token'
        : 'Token replaced'
      : changes.webhooks !== undefined
        ? `Instant delivery turned ${changes.webhooks ? 'on' : 'off'}`
        : changes.workflowActions !== undefined
          ? changes.workflowActions
            ? 'HubSpot workflows can create Weir events'
            : APP.workflowOff
          : 'HubSpot connection updated';
    toast.success(title, {
      description: restarted ? 'Weir reads new messages from now on.' : 'Recorded on the ledger.',
    });
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit {connection.name}</DialogTitle>
          <DialogDescription>
            Change who replies, which inboxes Weir reads, the switches and instant delivery, or
            paste a new token for the same HubSpot account.
          </DialogDescription>
        </DialogHeader>
        <form
          id={formId}
          className="grid gap-4"
          onSubmit={(event) => void submit(event)}
          noValidate
        >
          <AccountLine portalId={connection.portalId} uiDomain={connection.uiDomain} />
          <TextField
            formId={formId}
            name="name"
            label="Name"
            value={name}
            error={errors.name}
            onChange={(value) => {
              setName(value);
              clear('name');
            }}
          />
          {options.state === 'loading' ? (
            <p role="status" className="flex items-center gap-2 text-[13px] text-muted-foreground">
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Reading users and inboxes from HubSpot…
            </p>
          ) : options.state === 'failed' ? (
            <Alert variant="warning">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription>
                {COPY.optionsFailed} {options.message}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <ReplyAsField
                formId={formId}
                users={options.inspection.users}
                value={replyAs}
                error={
                  errors.replyAs ??
                  (replyAsGone && replyAs === connection.replyAs
                    ? RULES.hubspot.replyAsUnknown
                    : undefined)
                }
                onChange={(value) => {
                  setReplyAs(value);
                  clear('replyAs');
                }}
              />
              <InboxScopeField
                formId={formId}
                inboxes={options.inspection.inboxes}
                value={inboxIds}
                all={allInboxes}
                allConfirm={allConfirm}
                allAlreadyOn={connection.allInboxes}
                error={errors.inboxIds}
                disabled={busy}
                onChange={(value) => {
                  setInboxIds(value);
                  clear('inboxIds');
                }}
                onAll={(on) => {
                  setAllInboxes(on);
                  setAllConfirm('');
                  clear('inboxIds');
                }}
                onConfirm={(typed) => {
                  setAllConfirm(typed);
                  clear('inboxIds');
                }}
              />
            </>
          )}
          <SwitchField
            id={`${formId}-tickets`}
            label={COPY.ticketsLabel}
            hint={COPY.ticketsHint}
            checked={tickets}
            disabled={busy}
            onChange={setTickets}
          />
          <SwitchField
            id={`${formId}-handoff`}
            label={COPY.handoffLabel}
            hint={COPY.handoffHint}
            checked={handoff}
            disabled={busy}
            onChange={setHandoff}
          />
          {oauth ? (
            <SwitchField
              id={`${formId}-workflow-actions`}
              label={APP.workflowLabel}
              hint={APP.workflowHint}
              checked={workflowActions}
              disabled={busy}
              onChange={setWorkflowActions}
            />
          ) : null}
          <WebhooksField
            formId={formId}
            oauth={oauth}
            stored={connection.webhooks}
            url={webhookUrl}
            on={webhooks}
            onToggle={(next) => {
              setWebhooks(next);
              if (!next) {
                setAppSecret('');
                clear('appSecret');
              }
            }}
            secret={appSecret}
            onSecret={(value) => {
              setAppSecret(value);
              clear('appSecret');
            }}
            error={errors.appSecret}
            disabled={busy}
          />
          <div className="flex items-center gap-2">
            <Switch
              id={`${formId}-replace`}
              checked={replacing}
              disabled={busy}
              onCheckedChange={(checked) => {
                setReplacing(checked);
                if (!checked) {
                  setToken('');
                  clear('token');
                }
              }}
            />
            <Label htmlFor={`${formId}-replace`}>
              {oauth ? OAUTH.replaceLabel : 'Replace token'}
            </Label>
          </div>
          {replacing ? (
            <TextField
              formId={formId}
              name="token"
              label="New access token"
              type="password"
              mono
              autoFocus={replaceToken}
              placeholder="pat-…"
              hint={
                oauth
                  ? OAUTH.replaceHint
                  : 'A token of a private app in the same HubSpot account. Stored encrypted and never shown again; the old token stops being used when you save.'
              }
              value={token}
              error={errors.token}
              onChange={(value) => {
                setToken(value);
                clear('token');
              }}
            />
          ) : null}
          <FormAlert message={formError} />
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
