'use client';

// The Contracts page (T3.2, prototype agents-pages §4, D-119): the table of the workspace's
// contracts with risk, who may call them, the flow they start and their calls in the last 24
// hours, the empty state, and "New contract". Live: contract and flow changes on the ledger, and
// every event (coalesced), refetch the rows. New contracts flash once; while the pointer or focus
// is in the table, rows keep their places and new ones wait (CONVENTIONS §10.2).

import { useQuery } from '@tanstack/react-query';
import type { ContractListRow } from '@weir/core';
import {
  Badge,
  Button,
  cn,
  EmptyState,
  PageHeader,
  RiskBadge,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from '@weir/ui';
import { Bot, Plus, ScrollText } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useState } from 'react';
import { type ContractsActionResult, contractRowsAction } from '../../../../actions/contracts';
import { formatNumber } from '../../../../lib/events/format';
import { PALETTE_INTENTS } from '../../../../lib/palette';
import { usePaletteIntent } from '../../../../lib/use-palette-intent';
import type { TenantParams } from '../../../../server/tenant-context';
import { ContractDialog } from './_components/contract-dialog';
import { useContractLive } from './_components/use-contract-live';
import { useHeldRows } from './_components/use-held-rows';

function unwrap<T>(result: ContractsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export function ContractsView({
  params,
  base,
  workspaceId,
  canPublish,
  canCreateFlow = false,
  initialRows,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  canPublish: boolean;
  /** `flows:write`: the "Created" toast offers "New flow". */
  canCreateFlow?: boolean;
  initialRows: ContractListRow[];
}) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  // "Publish a contract" on the Overview checklist (`?new=1`, D-147).
  usePaletteIntent(PALETTE_INTENTS.create, () => {
    if (canPublish) setCreating(true);
  });
  const rows = useQuery({
    queryKey: ['ws', workspaceId, 'contracts', 'rows'],
    queryFn: async () => unwrap(await contractRowsAction(params)),
    initialData: initialRows,
  });
  const refetch = rows.refetch;
  const refresh = useCallback(() => void refetch(), [refetch]);
  useContractLive({ onChange: refresh, onCall: refresh });

  const held = useHeldRows(rows.data, (row) => row.id);
  const newContract = (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden="true" />
      New contract
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Contracts"
        description="Typed, versioned processes that agents and systems are allowed to trigger. An agent can only cause side effects through a contract it has been granted."
        actions={canPublish ? newContract : undefined}
      />
      {held.rows.length === 0 ? (
        <EmptyState
          icon={ScrollText}
          headingLevel={2}
          title="No contracts yet"
          description="Define a contract to let agents and API clients trigger a process safely: name, input schema, risk tier and who may call it."
          action={
            canPublish ? (
              <Button onClick={() => setCreating(true)}>
                <Plus aria-hidden="true" />
                Create a contract
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Table
          aria-label="Contracts"
          onPointerEnter={() => held.setReading('pointer', true)}
          onPointerLeave={() => held.setReading('pointer', false)}
          onFocus={() => held.setReading('focus', true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              held.setReading('focus', false);
            }
          }}
        >
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Contract</TableHead>
              <TableHead>Risk</TableHead>
              <TableHead className="hidden sm:table-cell">Callable by</TableHead>
              <TableHead className="hidden sm:table-cell">Flow</TableHead>
              <TableHead className="hidden text-right sm:table-cell">Calls 24h</TableHead>
              <TableHead className="hidden text-right sm:table-cell">Blocked</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {held.rows.map(({ item, fresh }) => {
              const href = `${base}/contracts/${encodeURIComponent(item.id)}`;
              return (
                <TableRow
                  key={item.id}
                  data-contract-id={item.id}
                  data-fresh={fresh || undefined}
                  className={cn(
                    'cursor-pointer',
                    fresh && 'animate-flash motion-reduce:animate-none',
                  )}
                  onClick={() => router.push(href)}
                >
                  {/* Below sm the name takes the free width and truncates (`w-full max-w-0`). */}
                  <TableCell className="max-sm:w-full max-sm:max-w-0 sm:max-w-[320px]">
                    <span className="flex items-baseline gap-1.5">
                      <Link
                        href={href}
                        title={item.name}
                        onClick={(e) => e.stopPropagation()}
                        className="min-w-0 truncate rounded-sm font-mono text-[13px] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                      >
                        {item.name}
                      </Link>
                      <span className="flex-none text-muted-foreground text-xs">
                        v{item.currentVersion}
                      </span>
                    </span>
                    <div className="truncate text-muted-foreground text-xs">{item.title}</div>
                  </TableCell>
                  <TableCell>
                    <RiskBadge risk={item.risk} />
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {item.agents.length > 0 ? (
                      <span className="flex max-w-[260px] flex-wrap gap-1">
                        {item.agents.map((agent) => (
                          <Badge key={agent.id} variant="agent" title={agent.name ?? agent.id}>
                            <Bot aria-hidden="true" />
                            <span
                              className={cn('max-w-[140px] truncate', !agent.name && 'font-mono')}
                            >
                              {agent.name ?? agent.id}
                            </span>
                          </Badge>
                        ))}
                      </span>
                    ) : (
                      <span className="text-[13px] text-muted-foreground">People and API only</span>
                    )}
                  </TableCell>
                  <TableCell className="hidden text-[13px] sm:table-cell">
                    {item.flows[0] ? (
                      <span className="block max-w-[200px] truncate">
                        {item.flows[0].name}
                        {item.flows.length > 1 ? (
                          <span className="text-muted-foreground"> +{item.flows.length - 1}</span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">None</span>
                    )}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {formatNumber(item.calls24h)}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {item.blocked24h > 0 ? (
                      <span className="text-danger">{formatNumber(item.blocked24h)}</span>
                    ) : (
                      '0'
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={item.status} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {canPublish ? (
        <ContractDialog
          open={creating}
          onOpenChange={setCreating}
          params={params}
          mode={{ kind: 'create' }}
          onDone={(contract) => {
            toast.success('Contract created', {
              description: 'Grant it to an agent and build the flow it triggers.',
              // Prototype agents-pages §4: opens New flow with this contract as the trigger.
              ...(canCreateFlow
                ? {
                    action: {
                      label: 'New flow',
                      onClick: () =>
                        router.push(
                          `${base}/flows?${PALETTE_INTENTS.create}=${encodeURIComponent(contract.id)}`,
                        ),
                    },
                  }
                : {}),
            });
            router.push(`${base}/contracts/${encodeURIComponent(contract.id)}`);
          }}
        />
      ) : null}
    </>
  );
}
