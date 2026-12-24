'use client';

// The Contract page (T3.2, prototype agents-pages §5, SPEC FR-30..33, D-115, D-119): header with
// version, risk and status; "Call contract" (the Send event dialog, prefilled), "New version" and
// the overflow menu (copy the JSON Schema, deprecate or reactivate); then the Schema, Access, MCP
// and API, Versions and Recent calls tabs. The tab is mirrored in `?tab=`. Live: this contract's
// ledger entries (and flow or key changes) refetch the page; events refetch recent calls.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ContractCall, ContractPage, SentEvent } from '@weir/core';
import { contractExampleBody, contractSummaryLine } from '@weir/schemas';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  RiskBadge,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import { Ban, Copy, Ellipsis, Pencil, Play, Send } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  type ContractsActionResult,
  contractCallsAction,
  contractPageAction,
  deprecateContractAction,
  reactivateContractAction,
} from '../../../../../actions/contracts';
import { runsTriggered } from '../../../../../lib/events/format';
import type { TenantParams } from '../../../../../server/tenant-context';
import { EventSheet, type SheetTab } from '../../events/event-sheet';
import { SendEventDialog } from '../../events/send-event-dialog';
import { useReturnFocus } from '../../events/use-return-focus';
import { ConfirmDialog } from '../_components/confirm-dialog';
import { ContractDialog } from '../_components/contract-dialog';
import { useContractLive } from '../_components/use-contract-live';
import { AccessTab } from './access-tab';
import { CallsTab } from './calls-tab';
import { copyText } from './copy';
import { ExposeTab } from './expose-tab';
import { readableSchema } from './schema-order';
import { SchemaTab } from './schema-tab';
import { CONTRACT_TAB_LABELS, CONTRACT_TABS, type ContractTab } from './tabs';
import { VersionsTab } from './versions-tab';

function unwrap<T>(result: ContractsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

interface ContractPermissions {
  publish: boolean;
  write: boolean;
  manageKeys: boolean;
  send: boolean;
}

export interface ContractViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  apiBaseUrl: string;
  can: ContractPermissions;
  knownNames: string[];
  initialPage: ContractPage;
  initialCalls: ContractCall[];
  initialTab: ContractTab;
}

export function ContractView(props: ContractViewProps) {
  const { params, base, workspaceId, timeZone, apiBaseUrl, can } = props;
  const contractId = props.initialPage.contract.id;
  const queryClient = useQueryClient();
  const pageKey = ['ws', workspaceId, 'contracts', 'page', contractId] as const;
  const callsKey = ['ws', workspaceId, 'contracts', 'calls', contractId] as const;

  const page = useQuery({
    queryKey: pageKey,
    queryFn: async () => unwrap(await contractPageAction(params, contractId)),
    initialData: props.initialPage,
  });
  const calls = useQuery({
    queryKey: callsKey,
    queryFn: async () => unwrap(await contractCallsAction(params, contractId)),
    initialData: props.initialCalls,
  });
  const refetchPage = page.refetch;
  const refetchCalls = calls.refetch;
  const refreshPage = useCallback(() => void refetchPage(), [refetchPage]);
  const refreshCalls = useCallback(() => void refetchCalls(), [refetchCalls]);
  useContractLive({ contractId, onChange: refreshPage, onCall: refreshCalls });

  const data = page.data;
  const { contract } = data;
  const active = contract.status === 'active';

  const [tab, setTab] = useState<ContractTab>(props.initialTab);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (tab === 'schema') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    const next = `${url.pathname}${url.search}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [tab]);

  const [versionOpen, setVersionOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [confirmStatus, setConfirmStatus] = useState(false);
  const [busy, setBusy] = useState(false);

  // The event sheet, for Recent calls rows and the toast after "Call contract".
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [sheetTab, setSheetTab] = useState<SheetTab>('overview');
  const openEvent = useCallback((id: string) => setSheetId(id), []);
  const closeSheet = useCallback(() => setSheetId(null), []);
  const restoreFocus = useReturnFocus(sheetId !== null);

  const copySchema = () =>
    copyText(JSON.stringify(readableSchema(contract.current.jsonSchema), null, 2), 'Schema copied');

  async function changeStatus() {
    setBusy(true);
    const result = active
      ? await deprecateContractAction(params, contract.id)
      : await reactivateContractAction(params, contract.id);
    setBusy(false);
    setConfirmStatus(false);
    if (result.ok) {
      queryClient.setQueryData(pageKey, { ...data, contract: result.value });
      toast.success(active ? 'Contract deprecated' : 'Contract reactivated', {
        description: contract.name,
      });
    } else {
      toast.error(
        active ? 'Could not deprecate the contract' : 'Could not reactivate the contract',
        {
          description: result.error,
        },
      );
    }
    refreshPage();
  }

  const afterSend = (sent: SentEvent) => {
    refreshCalls();
    const open = {
      label: sent.accepted ? 'View' : 'Details',
      onClick: () => openEvent(sent.event.id),
    };
    if (sent.accepted) {
      toast.success('Event accepted', {
        description: runsTriggered(sent.event.id, sent.runCount),
        action: open,
        duration: 7000,
      });
    } else {
      toast.error('Gateway blocked the event', {
        description: sent.event.reason ?? undefined,
        action: open,
        duration: 7000,
      });
    }
  };

  return (
    <>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="break-all font-mono font-semibold text-[22px] tracking-[-0.02em]">
              {contract.name}
            </h1>
            <Badge variant="outline">v{contract.currentVersion}</Badge>
            <RiskBadge risk={contract.risk} />
            {active ? null : <StatusBadge status="deprecated" />}
          </div>
          <p className="mt-1 max-w-[720px] text-[13.5px] text-muted-foreground">
            {contractSummaryLine(contract.title, contract.description)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {can.send ? (
            <Button variant="outline" onClick={() => setSendOpen(true)}>
              <Send aria-hidden="true" />
              Call contract
            </Button>
          ) : null}
          {can.publish && active ? (
            <Button variant="outline" onClick={() => setVersionOpen(true)}>
              <Pencil aria-hidden="true" />
              New version
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More contract actions">
                <Ellipsis aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void copySchema()}>
                <Copy aria-hidden="true" />
                Copy JSON Schema
              </DropdownMenuItem>
              {can.write ? (
                <DropdownMenuItem
                  variant={active ? 'destructive' : 'default'}
                  onSelect={() => setConfirmStatus(true)}
                >
                  {active ? <Ban aria-hidden="true" /> : <Play aria-hidden="true" />}
                  {active ? 'Deprecate' : 'Reactivate'}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(value) => setTab(value as ContractTab)} className="gap-4">
        {/* Underline tabs for page sections (agents-pages.md §2), as on Settings and Ledger. */}
        <TabsList variant="underline" aria-label="Contract">
          {CONTRACT_TABS.map((key) => (
            <TabsTrigger key={key} value={key}>
              {CONTRACT_TAB_LABELS[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="schema">
          <SchemaTab contract={contract} onCopy={() => void copySchema()} />
        </TabsContent>
        <TabsContent value="access">
          <AccessTab
            params={params}
            base={base}
            page={data}
            canWrite={can.write}
            canManageKeys={can.manageKeys}
            onChanged={refreshPage}
          />
        </TabsContent>
        <TabsContent value="expose">
          <ExposeTab contract={contract} apiBaseUrl={apiBaseUrl} />
        </TabsContent>
        <TabsContent value="versions">
          <VersionsTab versions={data.versions} timeZone={timeZone} />
        </TabsContent>
        <TabsContent value="calls">
          <CallsTab calls={calls.data} timeZone={timeZone} onOpen={openEvent} />
        </TabsContent>
      </Tabs>

      {can.publish && active ? (
        <ContractDialog
          open={versionOpen}
          onOpenChange={setVersionOpen}
          params={params}
          mode={{ kind: 'version', contract }}
          onDone={(updated) => {
            queryClient.setQueryData(pageKey, { ...data, contract: updated });
            refreshPage();
            toast.success(`v${updated.currentVersion} published`, { description: updated.name });
          }}
        />
      ) : null}
      {can.write ? (
        <ConfirmDialog
          open={confirmStatus}
          onOpenChange={setConfirmStatus}
          busy={busy}
          title={active ? 'Deprecate contract?' : 'Reactivate contract?'}
          description={
            active
              ? 'The gateway refuses new calls and agents are told the tool is gone. Existing runs finish.'
              : 'Agents granted it can call it again.'
          }
          confirm={active ? 'Deprecate' : 'Reactivate'}
          destructive={active}
          onConfirm={() => void changeStatus()}
        />
      ) : null}
      {can.send ? (
        <SendEventDialog
          open={sendOpen}
          onOpenChange={setSendOpen}
          params={params}
          knownNames={props.knownNames}
          initialName={contract.name}
          initialPayload={JSON.stringify(
            contractExampleBody(contract.current.fields, { optional: true }),
            null,
            2,
          )}
          onSent={afterSend}
        />
      ) : null}
      <EventSheet
        params={params}
        workspaceId={workspaceId}
        base={base}
        eventId={sheetId}
        timeZone={timeZone}
        canReplay={can.send}
        tab={sheetTab}
        onTabChange={setSheetTab}
        onClose={closeSheet}
        onCloseAutoFocus={restoreFocus}
        onOpenEvent={openEvent}
        onReplayed={(sent) => {
          closeSheet();
          afterSend(sent);
        }}
      />
    </>
  );
}
