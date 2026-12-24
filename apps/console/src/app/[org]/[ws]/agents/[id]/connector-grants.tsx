'use client';

// "Grant all read-only tools of this connection" (T7.10, outbound MCP connectors): on the agent's
// Access tab, one row per MCP connection with enabled read-only tools, granting the ones the agent
// does not have yet in one go. Each grant is recorded on the ledger by core. Grants apply at once
// (no "Save access"), so the card says so. Kept live by the Agent page's refresh (query key below).

import { useQuery } from '@tanstack/react-query';
import type { ConnectorToolSummary } from '@weir/core';
import { Button, Card, CardContent, toast } from '@weir/ui';
import { CircleX, Loader2, Plug } from 'lucide-react';
import { useState } from 'react';
import {
  grantReadOnlyToolsAction,
  listReadOnlyConnectorToolsAction,
} from '../../../../../actions/mcp-connections';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';

interface ConnectionTools {
  connectionId: string;
  connectionName: string;
  tools: ConnectorToolSummary[];
}

function byConnection(tools: readonly ConnectorToolSummary[]): ConnectionTools[] {
  const out = new Map<string, ConnectionTools>();
  for (const tool of tools) {
    const entry = out.get(tool.connectionId) ?? {
      connectionId: tool.connectionId,
      connectionName: tool.connectionName,
      tools: [],
    };
    entry.tools.push(tool);
    out.set(tool.connectionId, entry);
  }
  return [...out.values()];
}

/** The query key the Agent page refetches on live agent, contract and flow changes. */
export const connectorToolsKey = (workspaceId: string) =>
  ['ws', workspaceId, 'agents', 'connector-tools'] as const;

export function ConnectorGrants({
  params,
  workspaceId,
  agentId,
  grantedContractIds,
  canWrite,
  onGranted,
}: {
  params: TenantParams;
  workspaceId: string;
  agentId: string;
  grantedContractIds: readonly string[];
  canWrite: boolean;
  onGranted: () => void;
}) {
  const tools = useQuery({
    queryKey: connectorToolsKey(workspaceId),
    queryFn: async () => {
      const result = await listReadOnlyConnectorToolsAction(params);
      if (!result.ok) throw new Error(result.error);
      return byConnection(result.value);
    },
    retry: false,
  });
  const [busy, setBusy] = useState<string | null>(null);

  const description =
    'Read-only tools of connected MCP servers. The agent calls them through their contracts. Granted straight away and recorded on the ledger.';
  if (tools.isError) {
    return (
      <Card className="min-w-0">
        <CardHead title="Connector tools" description={description} />
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-1.5 text-[13px] text-danger" role="alert">
            <CircleX aria-hidden="true" className="size-3.5 flex-none" />
            Connector tools could not be loaded.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => void tools.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }
  const connections = tools.data;
  if (!connections || connections.length === 0) return null;

  async function grant(connection: ConnectionTools) {
    setBusy(connection.connectionId);
    const result = await grantReadOnlyToolsAction(params, connection.connectionId, agentId);
    setBusy(null);
    if (!result.ok) {
      toast.error('Could not grant the tools', { description: result.error });
      return;
    }
    toast.success(
      result.value.length === 0
        ? 'Nothing to grant'
        : `Granted ${result.value.length} read-only ${result.value.length === 1 ? 'tool' : 'tools'}`,
      { description: result.value.length > 0 ? 'Recorded on the ledger.' : undefined },
    );
    if (result.value.length > 0) onGranted();
  }

  return (
    <Card className="min-w-0">
      <CardHead title="Connector tools" description={description} />
      <CardContent className="grid gap-3">
        {connections.map((connection) => {
          const missing = connection.tools.filter(
            (t) => !grantedContractIds.includes(t.contractId),
          );
          return (
            <div
              key={connection.connectionId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
            >
              <div className="flex min-w-0 items-start gap-2">
                <Plug
                  aria-hidden="true"
                  className="mt-0.5 size-4 flex-none text-muted-foreground"
                />
                <div className="min-w-0">
                  <p className="font-medium text-[13.5px]">{connection.connectionName}</p>
                  <p className="break-all font-mono text-[12px] text-muted-foreground">
                    {connection.tools.map((t) => t.contractName).join(', ')}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canWrite || busy !== null || missing.length === 0}
                onClick={() => void grant(connection)}
              >
                {busy === connection.connectionId ? (
                  <Loader2 aria-hidden="true" className="animate-spin" />
                ) : null}
                {missing.length === 0
                  ? 'All read-only tools granted'
                  : 'Grant all read-only tools of this connection'}
              </Button>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
