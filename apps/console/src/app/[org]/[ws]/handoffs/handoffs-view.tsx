'use client';

// The Hand-offs page (D-275 to D-278): With the team, Given back and All tabs, the list newest
// first (open first on All), and a sheet with who handed off, why, the summary, the conversation,
// how each delivery went, and "Give back to agent" behind a confirmation that says what happens.
// Every `handoff.*` ledger entry refetches the list (and the open sheet); new rows flash once.

import type { HandoffView } from '@weir/schemas';
import { HANDOFF_COPY, HANDOFF_SHEET_PARAM } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  cn,
  EmptyState,
  PageHeader,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  StatusBadge,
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
import { CircleCheck, Headset, Info, Loader2, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  getHandoffAction,
  giveBackHandoffAction,
  listHandoffsAction,
} from '../../../../actions/handoffs';
import { Ago } from '../../../../components/ago';
import { useConversationLink } from '../../../../components/conversation/use-conversation-link';
import { useLiveTopic } from '../../../../components/live/live-provider';
import { ShadowConversationButton } from '../../../../components/shadow/start-shadow';
import { CONVERSATION_COPY } from '../../../../lib/conversation/drawer';
import { formatDateTime } from '../../../../lib/events/format';
import {
  channelLabel,
  HANDOFFS_COPY,
  handoffDeliveryBadge,
  handoffDeliveryRows,
  handoffPointsLabel,
  handoffStatusBadge,
  handoffTriggerLabel,
} from '../../../../lib/handoffs';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';
import { ConfirmDialog } from '../contracts/_components/confirm-dialog';

export type HandoffTab = 'open' | 'returned' | 'all';

const COPY = HANDOFFS_COPY;
const TAB_ORDER: readonly HandoffTab[] = ['open', 'returned', 'all'];

/** Writes the tab and the open hand-off into the URL without a navigation. */
function writeUrl(tab: HandoffTab, selected: string | null) {
  const url = new URL(window.location.href);
  if (tab === 'open') url.searchParams.delete('status');
  else url.searchParams.set('status', tab);
  if (selected) url.searchParams.set(HANDOFF_SHEET_PARAM, selected);
  else url.searchParams.delete(HANDOFF_SHEET_PARAM);
  window.history.replaceState(window.history.state, '', url);
}

export function HandoffsView({
  params,
  base,
  timeZone,
  initialTab,
  initialItems,
  initialSelected,
  canGiveBack,
  canShadow = false,
}: {
  params: TenantParams;
  base: string;
  timeZone: string;
  initialTab: HandoffTab;
  initialItems: HandoffView[];
  initialSelected: HandoffView | null;
  canGiveBack: boolean;
  /** D-320: may start a shadow run of a HubSpot conversation. */
  canShadow?: boolean;
}) {
  const [tab, setTab] = useState(initialTab);
  const [items, setItems] = useState(initialItems);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<HandoffView | null>(initialSelected);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const known = useRef(new Set(initialItems.map((item) => item.id)));
  const now = useNow(true, 30_000);
  const { org, ws } = params;

  const load = useCallback(
    async (next: HandoffTab, flash: boolean) => {
      const result = await listHandoffsAction({ org, ws }, next === 'all' ? null : next);
      if (!result.ok) {
        toast.error('Hand-offs not refreshed', { description: result.error });
        return;
      }
      const added = result.value.filter((item) => !known.current.has(item.id)).map((i) => i.id);
      for (const item of result.value) known.current.add(item.id);
      setItems(result.value);
      setFresh(flash ? new Set(added) : new Set());
    },
    [org, ws],
  );

  const refreshSelected = useCallback(
    async (id: string) => {
      const result = await getHandoffAction({ org, ws }, id);
      if (result.ok) setSelected((current) => (current?.id === id ? result.value : current));
    },
    [org, ws],
  );

  const tabRef = useRef(tab);
  tabRef.current = tab;
  const selectedRef = useRef(selected?.id ?? null);
  selectedRef.current = selected?.id ?? null;

  useLiveTopic(
    'ledger',
    (message) => {
      if (!message.type.startsWith('handoff.')) return;
      void load(tabRef.current, true);
      if (selectedRef.current && message.subject.id === selectedRef.current) {
        void refreshSelected(selectedRef.current);
      }
    },
    { invalidate: false },
  );

  useEffect(() => {
    if (fresh.size === 0) return;
    const timer = window.setTimeout(() => setFresh(new Set()), 1_600);
    return () => window.clearTimeout(timer);
  }, [fresh]);

  async function changeTab(next: string) {
    const value = (TAB_ORDER as readonly string[]).includes(next) ? (next as HandoffTab) : 'open';
    setTab(value);
    writeUrl(value, selected?.id ?? null);
    setLoading(true);
    await load(value, false);
    setLoading(false);
  }

  function open(item: HandoffView) {
    setSelected(item);
    writeUrl(tab, item.id);
  }

  function close() {
    setSelected(null);
    writeUrl(tab, null);
  }

  function givenBack(view: HandoffView) {
    setSelected(view);
    setItems((list) =>
      tab === 'open'
        ? list.filter((item) => item.id !== view.id)
        : list.map((item) => (item.id === view.id ? view : item)),
    );
  }

  const empty = COPY.page.empty[tab];
  return (
    <>
      <PageHeader title="Hand-offs" description={COPY.page.description} />
      <Tabs value={tab} onValueChange={(next) => void changeTab(next)} className="gap-0">
        <TabsList aria-label="Hand-offs" className="mb-4">
          {TAB_ORDER.map((key) => (
            <TabsTrigger key={key} value={key}>
              {COPY.page.tabs[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab}>
          {!canGiveBack ? (
            <Alert variant="info" className="mb-4">
              <Info aria-hidden="true" />
              <AlertDescription>{COPY.page.readOnly}</AlertDescription>
            </Alert>
          ) : null}
          {loading ? (
            <p
              className="flex items-center justify-center gap-2 rounded-xl border py-12 text-muted-foreground"
              role="status"
            >
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Loading hand-offs
            </p>
          ) : items.length === 0 ? (
            <EmptyState
              icon={tab === 'open' ? CircleCheck : Headset}
              headingLevel={2}
              title={empty.title}
              description={empty.description}
            />
          ) : (
            <Table aria-label="Hand-offs">
              <TableHeader>
                <TableRow>
                  <TableHead>{COPY.page.columns.reason}</TableHead>
                  <TableHead className="max-md:hidden">{COPY.page.columns.by}</TableHead>
                  <TableHead className="max-md:hidden">{COPY.page.columns.channel}</TableHead>
                  <TableHead>{COPY.page.columns.status}</TableHead>
                  <TableHead className="text-right">When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => {
                  const badge = handoffStatusBadge(item.status);
                  return (
                    <TableRow
                      key={item.id}
                      data-state={selected?.id === item.id ? 'selected' : undefined}
                      className={cn(
                        fresh.has(item.id) && 'animate-flash motion-reduce:animate-none',
                      )}
                    >
                      <TableCell className="max-w-[420px] whitespace-normal">
                        <button
                          type="button"
                          className="line-clamp-2 text-left font-medium hover:underline focus-visible:underline"
                          onClick={() => open(item)}
                        >
                          {item.reason}
                        </button>
                      </TableCell>
                      <TableCell className="max-md:hidden">{item.by.label}</TableCell>
                      <TableCell className="max-md:hidden">
                        {channelLabel(item.channel) || COPY.page.noConversation}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={badge.status} label={badge.label} />
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        <Ago iso={item.createdAt} now={now} timeZone={timeZone} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </TabsContent>
      </Tabs>
      <HandoffSheet
        params={{ org, ws }}
        base={base}
        handoff={selected}
        timeZone={timeZone}
        canGiveBack={canGiveBack}
        canShadow={canShadow}
        onClose={close}
        onGivenBack={givenBack}
      />
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[130px_1fr] gap-3 py-2 max-[480px]:grid-cols-1 max-[480px]:gap-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function HandoffSheet({
  params,
  base,
  handoff,
  timeZone,
  canGiveBack,
  canShadow = false,
  onClose,
  onGivenBack,
}: {
  params: TenantParams;
  base: string;
  handoff: HandoffView | null;
  timeZone: string;
  canGiveBack: boolean;
  canShadow?: boolean;
  onClose: () => void;
  onGivenBack: (view: HandoffView) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const conversation = handoff?.conversationId !== null;
  const conversationLink = useConversationLink();

  async function giveBack() {
    if (!handoff) return;
    setBusy(true);
    const result = await giveBackHandoffAction(params, handoff.id);
    setBusy(false);
    setConfirming(false);
    if (!result.ok) {
      toast.error('Not given back', { description: result.error });
      return;
    }
    onGivenBack(result.value);
    toast.success(conversation ? HANDOFF_COPY.giveBack.done : HANDOFF_COPY.giveBack.closed, {
      description: 'Recorded on the ledger.',
    });
  }

  const badge = handoff ? handoffStatusBadge(handoff.status) : null;
  return (
    <Sheet open={handoff !== null} onOpenChange={(next) => !next && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{COPY.sheet.title}</SheetTitle>
          <SheetDescription className="flex min-h-5 flex-wrap items-center gap-2">
            {handoff && badge ? (
              <>
                <StatusBadge status={badge.status} label={badge.label} />
                <span>{formatDateTime(handoff.createdAt, timeZone)}</span>
              </>
            ) : null}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          {handoff ? (
            <dl className="divide-y divide-border text-[13.5px]">
              <Row label={COPY.sheet.reason}>{handoff.reason}</Row>
              <Row label={COPY.sheet.summary}>
                {handoff.summary ? (
                  <span className="whitespace-pre-wrap">{handoff.summary}</span>
                ) : (
                  <span className="text-muted-foreground">{COPY.sheet.noSummary}</span>
                )}
              </Row>
              <Row label={COPY.sheet.by}>
                {handoff.by.kind === 'agent' && handoff.agentId ? (
                  <Link className="underline" href={`${base}/agents/${handoff.agentId}`}>
                    {handoff.by.label}
                  </Link>
                ) : (
                  handoff.by.label
                )}
              </Row>
              <Row label={COPY.sheet.trigger}>{handoffTriggerLabel(handoff)}</Row>
              {handoff.conversationId ? (
                <Row label={COPY.sheet.conversation}>
                  <span className="font-mono text-[12.5px]">{handoff.conversationId}</span>
                  <span className="text-muted-foreground"> · {channelLabel(handoff.channel)}</span>
                  <Link
                    className="mt-1 block font-medium text-agent underline-offset-2 hover:underline"
                    href={conversationLink(handoff.conversationId)}
                    scroll={false}
                  >
                    {CONVERSATION_COPY.open}
                  </Link>
                  {canShadow && handoff.channel === 'hubspot' && handoff.agentId ? (
                    <span className="mt-2 block">
                      <ShadowConversationButton
                        params={params}
                        agentId={handoff.agentId}
                        conversationId={handoff.conversationId}
                      />
                    </span>
                  ) : null}
                </Row>
              ) : null}
              {handoff.runId ? (
                <Row label={COPY.sheet.run}>
                  <Link
                    className="font-mono text-[12.5px] underline"
                    href={`${base}/runs/${handoff.runId}`}
                  >
                    {handoff.runId}
                  </Link>
                </Row>
              ) : null}
              <Row label={COPY.sheet.points}>{handoffPointsLabel(handoff)}</Row>
              {handoffDeliveryRows(handoff).map((row) => {
                const delivery = handoffDeliveryBadge(row.delivery);
                return (
                  <Row key={row.part} label={row.label}>
                    <span className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={delivery.status} label={delivery.label} />
                      {row.delivery.detail ? (
                        <span className="text-muted-foreground">{row.delivery.detail}</span>
                      ) : null}
                    </span>
                  </Row>
                );
              })}
              {handoff.returnedAt ? (
                <Row label={COPY.sheet.returned}>
                  {formatDateTime(handoff.returnedAt, timeZone)}
                  {handoff.returnedBy ? ` · ${handoff.returnedBy}` : ''}
                </Row>
              ) : null}
            </dl>
          ) : null}
        </SheetBody>
        {handoff?.status === 'open' && canGiveBack ? (
          <SheetFooter>
            <Button type="button" onClick={() => setConfirming(true)} disabled={busy}>
              <Undo2 aria-hidden="true" />
              {conversation ? HANDOFF_COPY.giveBack.action : HANDOFF_COPY.giveBack.closeAction}
            </Button>
          </SheetFooter>
        ) : null}
      </SheetContent>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        busy={busy}
        title={conversation ? HANDOFF_COPY.giveBack.confirmTitle : HANDOFF_COPY.giveBack.closeTitle}
        description={
          conversation ? HANDOFF_COPY.giveBack.confirmBody : HANDOFF_COPY.giveBack.closeBody
        }
        confirm={conversation ? HANDOFF_COPY.giveBack.action : HANDOFF_COPY.giveBack.closeAction}
        onConfirm={() => void giveBack()}
      />
    </Sheet>
  );
}
