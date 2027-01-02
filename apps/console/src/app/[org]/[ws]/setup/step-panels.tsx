'use client';

// The setup guide's step contents (R4, D-210). Each panel embeds the form or dialog of the step's
// full page, so creating, connecting and publishing go through exactly the same actions and
// services. `onChanged` asks the screen to re-read progress and the page's lists.

import { useQuery } from '@tanstack/react-query';
import type { NewFlowTriggerOptions } from '@weir/core';
import {
  type KnowledgeSourceStatus,
  type McpConnectionView,
  type ModelProvidersView,
  TEST_RUN_COPY,
} from '@weir/schemas';
import { Badge, Button, cn, Dialog, DialogContent, RiskBadge, StatusBadge, toast } from '@weir/ui';
import { Bot, Check, FilePlus2, Plug, Plus, ScrollText, UserPlus, Workflow } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { agentFormOptionsAction } from '../../../../actions/agents';
import { updateMcpToolAction } from '../../../../actions/mcp-connections';
import { publishSetupFlowAction } from '../../../../actions/setup';
import type { NewFlowContractOption } from '../../../../lib/flow-builder/new-flow';
import {
  AGENT_TEMPLATE,
  CONTRACT_TEMPLATES,
  type ContractTemplate,
  contractTemplateValues,
  SETUP_COPY,
} from '../../../../lib/setup/steps';
import type { TenantParams } from '../../../../server/tenant-context';
import { NewAgentForm } from '../agents/_components/new-agent-dialog';
import { PlaygroundTab } from '../agents/[id]/playground-tab';
import { ContractDialog } from '../contracts/_components/contract-dialog';
import { AddConnectionDialog } from '../developers/_components/connections-tab';
import { NewFlowDialog } from '../flows/_components/new-flow-dialog';
import { AddSourceDialog } from '../knowledge/_components/add-source-dialog';
import { InviteDialog } from '../settings/[tab]/members-tab';
import { ModelProvidersTab } from '../settings/[tab]/model-providers';

interface SetupAgent {
  id: string;
  name: string;
  status: 'active' | 'paused';
  subscribes: string[];
}

export interface SetupData {
  params: TenantParams;
  base: string;
  workspaceId: string;
  workspaceName: string;
  timeZone: string;
  providers: ModelProvidersView;
  sources: { id: string; name: string; status: KnowledgeSourceStatus }[];
  connections: McpConnectionView[] | null;
  contracts: NewFlowContractOption[];
  agents: SetupAgent[];
  flows: { id: string; name: string; status: string }[];
  triggerOptions: NewFlowTriggerOptions;
  emailConfigured: boolean;
}

interface PanelProps {
  data: SetupData;
  /** The member may do this step (otherwise its state is shown read-only). */
  canAct: boolean;
  /** Re-read progress and the page's lists after something was created. */
  onChanged: () => void;
}

/** A selectable card for templates and their Custom option. */
function ChoiceCard({
  icon,
  title,
  body,
  badge,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  badge?: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-24 flex-col gap-1 rounded-xl border bg-card p-4 text-left transition-colors hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span className="flex items-center gap-2 font-medium">
        <span aria-hidden="true" className="text-muted-foreground [&_svg]:size-4">
          {icon}
        </span>
        <span className="min-w-0 break-words">{title}</span>
        {badge ? (
          <Badge variant="outline" className="ml-auto">
            {badge}
          </Badge>
        ) : null}
      </span>
      <span className="text-muted-foreground text-sm">{body}</span>
    </button>
  );
}

function ReadOnlyNote() {
  return <p className="rounded-lg border bg-muted/40 p-3 text-sm">{SETUP_COPY.readOnly}</p>;
}

function DoneNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-sm text-success">
      <Check aria-hidden="true" className="size-4" />
      <span>{children}</span>
    </p>
  );
}

export function ProviderPanel({ data, canAct }: PanelProps) {
  return (
    <div className="grid gap-4">
      <ModelProvidersTab params={data.params} initial={data.providers} canManage={canAct} />
      <p className="text-muted-foreground text-sm">{SETUP_COPY.embeddingNote}</p>
    </div>
  );
}

const SOURCE_STATE: Record<KnowledgeSourceStatus, { status: string; label: string }> = {
  indexing: { status: 'running', label: 'Indexing' },
  indexed: { status: 'completed', label: 'Indexed' },
  connected: { status: 'completed', label: 'Connected' },
  failed: { status: 'failed', label: 'Failed' },
};

export function KnowledgePanel({ data, canAct, onChanged }: PanelProps) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="grid gap-4">
      {canAct ? (
        <ChoiceCard
          icon={<FilePlus2 />}
          title="Add files"
          body="PDF, Word, Markdown, HTML or text. Each file is split, indexed and cited in answers."
          onClick={() => setAdding(true)}
        />
      ) : (
        <ReadOnlyNote />
      )}
      {data.sources.length > 0 ? (
        <ul aria-label="Knowledge sources" className="divide-y rounded-xl border">
          {data.sources.map((source) => (
            <li key={source.id} className="flex items-center gap-3 px-4 py-3 text-sm">
              <span className="min-w-0 flex-1 truncate">{source.name}</span>
              <StatusBadge
                status={SOURCE_STATE[source.status].status}
                label={SOURCE_STATE[source.status].label}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-muted-foreground text-sm">
        Indexing carries on in the background.{' '}
        <Link className="underline" href={`${data.base}/knowledge`}>
          Open Knowledge
        </Link>{' '}
        to test retrieval.
      </p>
      {canAct ? (
        <AddSourceDialog
          open={adding}
          onOpenChange={setAdding}
          params={data.params}
          onAdded={(source) => {
            toast.success(`${source.name} added. Indexing has started.`);
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

/** Tools the server marks read-only that can still be switched on. */
function readOnlyTools(connection: McpConnectionView) {
  return connection.tools.filter(
    (tool) =>
      tool.annotations.readOnlyHint === true && !tool.enabled && tool.available && !tool.problem,
  );
}

export function SystemsPanel({ data, canAct, onChanged }: PanelProps) {
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  if (!canAct || data.connections === null) return <ReadOnlyNote />;
  const enableReadOnly = async (connection: McpConnectionView) => {
    setBusy(connection.id);
    let failed = 0;
    for (const tool of readOnlyTools(connection)) {
      const result = await updateMcpToolAction(data.params, connection.id, tool.name, {
        enabled: true,
      });
      if (!result.ok) failed += 1;
    }
    setBusy(null);
    if (failed > 0) toast.error(`${failed} tools could not be turned on. Try again in a moment.`);
    else toast.success(`Read-only tools of ${connection.name} are on.`);
    onChanged();
  };
  return (
    <div className="grid gap-4">
      <ChoiceCard
        icon={<Plug />}
        title="Add an MCP server"
        body="Your property management system, ticketing or any MCP server: its URL and how to sign in."
        onClick={() => setAdding(true)}
      />
      {data.connections.map((connection) => {
        const toEnable = readOnlyTools(connection);
        return (
          <section
            key={connection.id}
            aria-label={connection.name}
            className="grid gap-2 rounded-xl border p-4"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate font-medium">{connection.name}</h3>
              <Button
                size="sm"
                variant="outline"
                disabled={toEnable.length === 0 || busy !== null}
                onClick={() => void enableReadOnly(connection)}
              >
                {toEnable.length > 0
                  ? `Turn on ${toEnable.length} read-only tools`
                  : 'Read-only tools are on'}
              </Button>
            </div>
            <ul aria-label={`Tools of ${connection.name}`} className="grid gap-1 text-sm">
              {connection.tools.map((tool) => (
                <li key={tool.name} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {tool.contractName}
                  </span>
                  <RiskBadge risk={tool.risk} />
                  <span className="w-12 text-right text-muted-foreground text-xs">
                    {tool.enabled ? 'On' : 'Off'}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <AddConnectionDialog
        open={adding}
        onOpenChange={setAdding}
        params={data.params}
        onAdded={(connection) => {
          toast.success(`${connection.name} connected.`);
          onChanged();
        }}
      />
    </div>
  );
}

export function ContractPanel({ data, canAct, onChanged }: PanelProps) {
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<ContractTemplate | null>(null);
  const toolContracts = (data.connections ?? []).flatMap((c) =>
    c.tools.filter((t) => t.enabled).map((t) => t.contractName),
  );
  if (!canAct) return <ReadOnlyNote />;
  const start = (next: ContractTemplate | null) => {
    setTemplate(next);
    setOpen(true);
  };
  return (
    <div className="grid gap-4">
      <p className="text-muted-foreground text-sm">
        Start from a template, or define your own fields. Nothing happens outside a contract.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {CONTRACT_TEMPLATES.map((t) => (
          <ChoiceCard
            key={t.id}
            icon={<ScrollText />}
            title={t.name}
            body={t.description}
            badge={`Risk: ${t.risk}`}
            onClick={() => start(t)}
          />
        ))}
        <ChoiceCard
          icon={<Plus />}
          title="Custom"
          body="Name the action and choose its fields, risk and approval yourself."
          onClick={() => start(null)}
        />
      </div>
      {toolContracts.length > 0 ? (
        <p className="text-sm">
          Your connected tools are contracts already:{' '}
          <span className="font-mono text-xs">{toolContracts.join(', ')}</span>.
        </p>
      ) : null}
      {data.contracts.length > 0 ? (
        <DoneNote>
          {data.contracts.length === 1
            ? `${data.contracts[0]?.name} is live.`
            : `${data.contracts.length} contracts are live.`}
        </DoneNote>
      ) : null}
      <ContractDialog
        open={open}
        onOpenChange={setOpen}
        params={data.params}
        mode={{
          kind: 'create',
          ...(template ? { initial: (makeKey) => contractTemplateValues(template, makeKey) } : {}),
        }}
        onDone={(contract) => {
          toast.success(`${contract.name} created.`);
          onChanged();
        }}
      />
    </div>
  );
}

export function AgentPanel({ data, canAct, onChanged }: PanelProps) {
  const [open, setOpen] = useState(false);
  const [fromTemplate, setFromTemplate] = useState(true);
  const options = useQuery({
    queryKey: ['setup', 'agent-options', data.params.org, data.params.ws],
    queryFn: async () => {
      const result = await agentFormOptionsAction(data.params);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    enabled: open,
  });
  if (!canAct) return <ReadOnlyNote />;
  const start = (template: boolean) => {
    setFromTemplate(template);
    setOpen(true);
  };
  return (
    <div className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <ChoiceCard
          icon={<Bot />}
          title={AGENT_TEMPLATE.name}
          body="Answers guests from your knowledge and requests your contracts. Daily budget £20."
          badge="Template"
          onClick={() => start(true)}
        />
        <ChoiceCard
          icon={<Plus />}
          title="Custom"
          body="Choose its name, model, purpose, what it listens to and its budget yourself."
          onClick={() => start(false)}
        />
      </div>
      {data.agents.length > 0 ? (
        <DoneNote>
          {data.agents.map((a) => a.name).join(', ')}{' '}
          {data.agents.length === 1 ? 'is ready.' : 'are ready.'}
        </DoneNote>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="wide">
          {open ? (
            <NewAgentForm
              params={data.params}
              base={data.base}
              options={options.data}
              {...(fromTemplate
                ? {
                    initial: (o) => ({
                      name: AGENT_TEMPLATE.name,
                      purpose: AGENT_TEMPLATE.purpose,
                      listensTo: AGENT_TEMPLATE.listensTo,
                      budget: AGENT_TEMPLATE.budget,
                      contractIds: o.contracts.map((c) => c.id),
                    }),
                  }
                : {})}
              onDone={(agent) => {
                setOpen(false);
                toast.success(`${agent.name} created.`);
                onChanged();
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function FlowPanel({ data, canAct, onChanged }: PanelProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [blank, setBlank] = useState(false);
  const [publishing, setPublishing] = useState<string | null>(null);
  if (!canAct) return <ReadOnlyNote />;
  const contract = data.contracts.find((c) => c.flowId === null) ?? data.contracts[0] ?? null;
  const drafts = data.flows.filter((f) => f.status === 'draft');
  const live = data.flows.filter((f) => f.status === 'active');
  const publish = async (id: string, name: string) => {
    setPublishing(id);
    const result = await publishSetupFlowAction(data.params, id);
    setPublishing(null);
    if (!result.ok) {
      toast.error(result.error, {
        action: { label: 'Open', onClick: () => router.push(`${data.base}/flows/${id}`) },
      });
      return;
    }
    toast.success(`${name} is live.`);
    onChanged();
  };
  return (
    <div className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <ChoiceCard
          icon={<Workflow />}
          title={contract ? `When ${contract.name} is requested` : 'Human in the loop'}
          body="An agent checks the request, a person approves, then the system is updated and the guest told."
          badge="Template"
          onClick={() => {
            setBlank(false);
            setOpen(true);
          }}
        />
        <ChoiceCard
          icon={<Plus />}
          title="Start from blank"
          body="Choose what starts it, then build the steps yourself on the canvas."
          onClick={() => {
            setBlank(true);
            setOpen(true);
          }}
        />
      </div>
      {drafts.length > 0 ? (
        <ul aria-label="Draft flows" className="divide-y rounded-xl border">
          {drafts.map((flow) => (
            <li key={flow.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className="min-w-0 flex-1 truncate">{flow.name}</span>
              <Button size="sm" variant="ghost" asChild>
                <Link href={`${data.base}/flows/${flow.id}`}>Open builder</Link>
              </Button>
              <Button
                size="sm"
                disabled={publishing !== null}
                onClick={() => void publish(flow.id, flow.name)}
              >
                Publish flow
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {live.length > 0 ? (
        <DoneNote>
          {live.length === 1 ? `${live[0]?.name} is live.` : `${live.length} flows are live.`}
        </DoneNote>
      ) : null}
      <p className="text-muted-foreground text-sm">
        Publishing makes a flow live. {TEST_RUN_COPY.summary} {TEST_RUN_COPY.neverSent}
      </p>
      <NewFlowDialog
        params={data.params}
        open={open}
        onOpenChange={setOpen}
        contracts={data.contracts}
        firstAgentId={data.agents[0]?.id ?? null}
        triggerOptions={data.triggerOptions}
        workspaceName={data.workspaceName}
        timeZone={data.timeZone}
        flowHref={(id) => `${data.base}/flows/${id}`}
        developersHref={`${data.base}/developers`}
        contractsHref={`${data.base}/contracts`}
        initialContractId={blank ? null : (contract?.id ?? null)}
        initialTemplate={blank ? 'blank' : 'human'}
        onCreated={(id) => {
          if (blank) {
            router.push(`${data.base}/flows/${id}`);
            return;
          }
          onChanged();
        }}
      />
    </div>
  );
}

export function TryPanel({ data, canAct }: PanelProps) {
  const agent = data.agents.find((a) => a.subscribes.includes('guest.message.received'));
  if (!agent) {
    return (
      <p className="rounded-lg border bg-muted/40 p-3 text-sm">
        Create an agent that listens to guest messages first (step 5), then talk to it here.
      </p>
    );
  }
  return (
    <div className="grid gap-3">
      <PlaygroundTab
        params={data.params}
        base={data.base}
        workspaceId={data.workspaceId}
        timeZone={data.timeZone}
        agent={{ id: agent.id, name: agent.name, status: agent.status }}
        canSend={canAct}
      />
      <p className={cn('text-muted-foreground text-sm')}>Everything above is in the ledger.</p>
    </div>
  );
}

export function TeamPanel({ data, canAct, onChanged }: PanelProps) {
  const [open, setOpen] = useState(false);
  if (!canAct) return <ReadOnlyNote />;
  return (
    <div className="grid gap-4">
      <ChoiceCard
        icon={<UserPlus />}
        title="Invite people"
        body="Add email addresses and a role for each person. Invitations last 7 days."
        onClick={() => setOpen(true)}
      />
      <InviteDialog
        open={open}
        onOpenChange={setOpen}
        params={data.params}
        emailConfigured={data.emailConfigured}
        onDone={() => {
          onChanged();
        }}
      />
    </div>
  );
}
