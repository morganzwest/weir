'use client';

// Tests tab (D-287 to D-290): the agent's saved test conversations with their latest result and
// how it compares with the run before; "Run all" and "Run" on one test; the switches ("Run tests
// after each change", the judge); recent runs with their pass rate and the change from the run
// before; a run's results with every expectation checked. Tests run in test mode: nothing is
// published or sent, and their cost counts toward the agent's budget. Saving, removing, running
// and the switches need `agents:write`; everyone else sees the results.

import { useQuery } from '@tanstack/react-query';
import type {
  AgentTestCaseView,
  AgentTestResultView,
  AgentTestRunDetail,
  AgentTestRunView,
  AgentTests,
} from '@weir/core';
import {
  AGENT_TEST_ACTION_LABELS,
  AGENT_TEST_OBSERVED_LABELS,
  type AgentTestChange,
  type AgentTestResultStatus,
  agentTestPassRate,
  agentTestRunLabel,
  formatMicroPence,
  formatTestSeconds,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Label,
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
  ArrowDownRight,
  ArrowUpRight,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Ellipsis,
  FlaskConical,
  Loader2,
  Minus,
  Pencil,
  Play,
  Plus,
  Sparkles,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useState } from 'react';
import {
  agentTestRunAction,
  deleteAgentTestAction,
  runAgentTestsAction,
  saveAgentTestAction,
  setAgentTestSettingsAction,
} from '../../../../../actions/agent-tests';
import type { AgentsActionResult } from '../../../../../actions/agents';
import { formatDateTime } from '../../../../../lib/events/format';
import { formatRecentTime } from '../../../../../lib/events/recent-time';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { TestCaseDialog } from './test-case-dialog';

export interface TestsTabProps {
  params: TenantParams;
  workspaceId: string;
  agent: { id: string; name: string };
  tests: AgentTests | undefined;
  /** Granted contracts, for "Calls a contract". */
  contracts: readonly string[];
  timeZone: string;
  canWrite: boolean;
  /** Refetch the tests (after a save, a run or a removal). */
  onChanged: () => void;
}

/** A test's result: always an icon and a word. */
function TestResultBadge({ status }: { status: AgentTestResultStatus | null }) {
  switch (status) {
    case 'passed':
      return (
        <Badge variant="success">
          <CircleCheck aria-hidden="true" />
          Passed
        </Badge>
      );
    case 'failed':
      return (
        <Badge variant="danger">
          <CircleX aria-hidden="true" />
          Failed
        </Badge>
      );
    case 'errored':
      return (
        <Badge variant="warning">
          <TriangleAlert aria-hidden="true" />
          Did not run
        </Badge>
      );
    case 'pending':
      return <StatusBadge status="queued" label="Waiting" />;
    default:
      return (
        <Badge variant="secondary">
          <CircleDashed aria-hidden="true" />
          Not run
        </Badge>
      );
  }
}

const CHANGE_LABELS: Record<AgentTestChange, string | null> = {
  new: 'First result',
  not_run: null,
  unchanged: 'No change',
  fixed: 'Fixed',
  newly_failing: 'Newly failing',
  still_failing: 'Still failing',
};

function ChangeNote({ change }: { change: AgentTestChange }) {
  const label = CHANGE_LABELS[change];
  if (!label) return <span className="text-muted-foreground">-</span>;
  const tone =
    change === 'newly_failing'
      ? 'text-danger'
      : change === 'fixed'
        ? 'text-success'
        : 'text-muted-foreground';
  const Icon =
    change === 'newly_failing'
      ? ArrowDownRight
      : change === 'fixed'
        ? ArrowUpRight
        : change === 'still_failing'
          ? CircleMinus
          : Minus;
  return (
    <span className={`inline-flex items-center gap-1 text-[13px] ${tone}`}>
      <Icon aria-hidden="true" className="size-3.5" />
      {label}
    </span>
  );
}

function expectationSummary(test: AgentTestCaseView['test']): string {
  if (!test) return 'Could not be read';
  const { expect } = test;
  const parts: string[] = [
    expect.action === 'contract' && expect.contract
      ? `Calls ${expect.contract}`
      : AGENT_TEST_ACTION_LABELS[expect.action],
  ];
  const checks =
    expect.replyIncludes.length +
    expect.replyExcludes.length +
    expect.arguments.length +
    (expect.maxLatencyMs === undefined ? 0 : 1) +
    (expect.judge ? 1 : 0);
  if (checks > 0) parts.push(`${checks} ${checks === 1 ? 'check' : 'checks'}`);
  return parts.join(' · ');
}

const TRIGGER_LABELS = { manual: 'By hand', change: 'After a change' } as const;

function runResult(run: AgentTestRunView): string {
  if (run.status === 'failed') return run.reason ?? 'Could not run';
  if (run.status !== 'completed') return `${run.total} ${run.total === 1 ? 'test' : 'tests'}`;
  return agentTestRunLabel(run);
}

function passRate(run: AgentTestRunView): string {
  if (run.status !== 'completed') return '-';
  const rate = agentTestPassRate(run);
  return rate === null ? '-' : `${rate}%`;
}

function unwrap<T>(result: AgentsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export function TestsTab(props: TestsTabProps) {
  const { params, agent, tests, contracts, timeZone, canWrite, onChanged } = props;
  const [editing, setEditing] = useState<AgentTestCaseView | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [removing, setRemoving] = useState<AgentTestCaseView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [shownRun, setShownRun] = useState<{ id: string; caseId?: string } | null>(null);

  if (!tests) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-10 text-[13.5px] text-muted-foreground">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading tests
        </CardContent>
      </Card>
    );
  }

  const { cases, runs, latestRun, settings, active } = tests;
  const lastDone = runs.find((r) => r.status === 'completed');
  const before = lastDone
    ? runs.slice(runs.indexOf(lastDone) + 1).find((r) => r.status === 'completed')
    : undefined;
  const canRun = canWrite && !active && cases.length > 0;

  async function startRun(caseId?: string) {
    setBusy(caseId ?? 'all');
    const result = await runAgentTestsAction(params, agent.id, caseId ? { caseId } : {});
    setBusy(null);
    if (result.ok) {
      toast.success(caseId ? 'Test queued' : 'Tests queued', {
        description: 'Results appear here as each test finishes.',
      });
    } else {
      toast.error('Could not run the tests', { description: result.error });
    }
    onChanged();
  }

  async function changeSetting(key: 'runAfterChange' | 'judge', on: boolean) {
    setBusy(key);
    const result = await setAgentTestSettingsAction(params, agent.id, { [key]: on });
    setBusy(null);
    if (!result.ok) toast.error('Could not save the setting', { description: result.error });
    onChanged();
  }

  async function remove() {
    if (!removing) return;
    setBusy('remove');
    const result = await deleteAgentTestAction(params, agent.id, removing.id);
    setBusy(null);
    if (result.ok) {
      toast.success('Test removed', { description: removing.name });
      setRemoving(null);
    } else {
      toast.error('Could not remove the test', { description: result.error });
    }
    onChanged();
  }

  function openEditor(testCase: AgentTestCaseView | null) {
    setEditing(testCase);
    setDialogOpen(true);
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="grid min-w-0 gap-4">
        <Card>
          <CardHead
            title="Tests"
            description="Saved conversations with what the agent should do. Tests never publish events or send replies."
            action={
              canWrite ? (
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => openEditor(null)}>
                    <Plus aria-hidden="true" />
                    Add test
                  </Button>
                  <Button disabled={!canRun || busy !== null} onClick={() => void startRun()}>
                    {busy === 'all' || active ? (
                      <Loader2 aria-hidden="true" className="animate-spin" />
                    ) : (
                      <Play aria-hidden="true" />
                    )}
                    {active ? 'Running' : 'Run all'}
                  </Button>
                </div>
              ) : null
            }
          />
          <CardContent>
            {cases.length === 0 ? (
              <EmptyState
                icon={FlaskConical}
                title="No tests yet"
                description="Save a guest message and what the agent should do with it. Run the tests by hand, or after each change to the agent."
                action={
                  canWrite ? (
                    <Button onClick={() => openEditor(null)}>
                      <Plus aria-hidden="true" />
                      Add test
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Test</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="hidden sm:table-cell">Since the run before</TableHead>
                    <TableHead>
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cases.map((testCase) => (
                    <TableRow key={testCase.id}>
                      <TableCell className="max-w-[320px]">
                        {testCase.latest ? (
                          <button
                            type="button"
                            className="block max-w-full truncate text-left font-medium underline-offset-4 hover:underline focus-visible:underline focus-visible:outline-none"
                            onClick={() =>
                              setShownRun({
                                id: testCase.latest?.testRunId ?? '',
                                caseId: testCase.id,
                              })
                            }
                          >
                            {testCase.name}
                          </button>
                        ) : (
                          <span className="block truncate font-medium">{testCase.name}</span>
                        )}
                        <span className="block truncate text-[12.5px] text-muted-foreground">
                          {expectationSummary(testCase.test)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <TestResultBadge status={testCase.latest?.status ?? null} />
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        <ChangeNote change={testCase.change} />
                      </TableCell>
                      <TableCell className="text-right">
                        {canWrite ? (
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={active || busy !== null || !testCase.test}
                              onClick={() => void startRun(testCase.id)}
                              aria-label={`Run ${testCase.name}`}
                            >
                              {busy === testCase.id ? (
                                <Loader2 aria-hidden="true" className="animate-spin" />
                              ) : (
                                <Play aria-hidden="true" />
                              )}
                              <span className="hidden md:inline">Run</span>
                            </Button>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  aria-label={`More actions for ${testCase.name}`}
                                >
                                  <Ellipsis aria-hidden="true" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onSelect={() => openEditor(testCase)}>
                                  <Pencil aria-hidden="true" />
                                  Edit test
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() => setRemoving(testCase)}
                                >
                                  <Trash2 aria-hidden="true" />
                                  Remove test
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHead
            title="Recent runs"
            description="The newest first, with the change in pass rate from the run before."
          />
          <CardContent>
            {runs.length === 0 ? (
              <p className="text-[13.5px] text-muted-foreground">No runs yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="hidden sm:table-cell">Pass rate</TableHead>
                    <TableHead className="hidden md:table-cell">Started</TableHead>
                    <TableHead className="hidden md:table-cell text-right">Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((run) => (
                    <TableRow key={run.id}>
                      <TableCell>
                        <button
                          type="button"
                          className="font-mono text-[13px] underline-offset-4 hover:underline focus-visible:underline focus-visible:outline-none"
                          title={formatDateTime(run.createdAt, timeZone)}
                          onClick={() => setShownRun({ id: run.id })}
                        >
                          {formatRecentTime(run.createdAt, timeZone)}
                        </button>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-2">
                          {run.status === 'completed' ? null : <StatusBadge status={run.status} />}
                          <span className="text-[13.5px]">{runResult(run)}</span>
                        </div>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell tabular-nums">
                        {passRate(run)}
                      </TableCell>
                      <TableCell className="hidden md:table-cell text-[13px] text-muted-foreground">
                        {TRIGGER_LABELS[run.trigger]}
                        {run.agentVersion === null ? null : ` · v${run.agentVersion}`}
                      </TableCell>
                      <TableCell className="hidden md:table-cell text-right font-mono text-[13px] tabular-nums">
                        {formatMicroPence(run.costMicroPence)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4">
        <Card>
          <CardHead title="Latest run" />
          <CardContent className="grid gap-2">
            {lastDone ? (
              <>
                <p className="font-semibold text-[28px] tabular-nums tracking-[-0.02em]">
                  {passRate(lastDone)}
                </p>
                <p className="text-[13.5px]">{agentTestRunLabel(lastDone)}</p>
                <PassRateChange latest={lastDone} before={before} />
                <p className="text-[13px] text-muted-foreground">
                  {formatDateTime(lastDone.createdAt, timeZone)} ·{' '}
                  {formatMicroPence(lastDone.costMicroPence)}
                </p>
              </>
            ) : (
              <p className="text-[13.5px] text-muted-foreground">No completed run yet.</p>
            )}
            {active && latestRun ? (
              <p
                className="flex items-center gap-2 text-[13px] text-muted-foreground"
                role="status"
              >
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                Running {latestRun.results.filter((r) => r.status !== 'pending').length} of{' '}
                {latestRun.total}
              </p>
            ) : null}
          </CardContent>
        </Card>
        <Card>
          <CardHead title="Settings" />
          <CardContent className="grid gap-4">
            <SettingSwitch
              id="tests-after-change"
              label="Run tests after each change"
              hint="Runs every test when the agent’s configuration or access changes."
              checked={settings.runAfterChange}
              disabled={!canWrite || busy !== null}
              onChange={(on) => void changeSetting('runAfterChange', on)}
            />
            <SettingSwitch
              id="tests-judge"
              label="Judge expectations"
              hint="Checks plain-language expectations with the agent’s own model. Its cost counts toward the budget."
              checked={settings.judge}
              disabled={!canWrite || busy !== null}
              onChange={(on) => void changeSetting('judge', on)}
            />
          </CardContent>
        </Card>
      </div>

      {canWrite ? (
        <TestCaseDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          editing={editing}
          contracts={contracts}
          onSave={async ({ input }) => {
            const result = await saveAgentTestAction(
              params,
              agent.id,
              editing
                ? { id: editing.id, expectedUpdatedAt: editing.updatedAt, test: input }
                : { test: input },
            );
            if (!result.ok) {
              return { ok: false, error: result.error, fieldErrors: result.fieldErrors };
            }
            toast.success(editing ? 'Test saved' : 'Test added', { description: input.name });
            onChanged();
            return { ok: true };
          }}
        />
      ) : null}
      {canWrite ? (
        <ConfirmDialog
          open={removing !== null}
          onOpenChange={(open) => (open ? null : setRemoving(null))}
          busy={busy === 'remove'}
          title={`Remove ${removing?.name ?? 'test'}?`}
          description="The test is removed from this agent and stops running. Results of earlier runs are kept until they expire."
          confirm="Remove test"
          destructive
          onConfirm={() => void remove()}
        />
      ) : null}
      <RunDialog
        params={params}
        agentId={agent.id}
        run={shownRun}
        latestRun={latestRun}
        timeZone={timeZone}
        onClose={() => setShownRun(null)}
      />
    </div>
  );
}

function PassRateChange({
  latest,
  before,
}: {
  latest: AgentTestRunView;
  before: AgentTestRunView | undefined;
}) {
  const now = agentTestPassRate(latest);
  const then = before ? agentTestPassRate(before) : null;
  if (now === null || then === null) {
    return <p className="text-[13px] text-muted-foreground">No earlier run to compare with.</p>;
  }
  const diff = now - then;
  if (diff === 0) {
    return (
      <p className="flex items-center gap-1 text-[13px] text-muted-foreground">
        <Minus aria-hidden="true" className="size-3.5" />
        Same as the run before
      </p>
    );
  }
  const up = diff > 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  return (
    <p className={`flex items-center gap-1 text-[13px] ${up ? 'text-success' : 'text-danger'}`}>
      <Icon aria-hidden="true" className="size-3.5" />
      {up ? 'Up' : 'Down'} {Math.abs(diff)} points from the run before ({then}%)
    </p>
  );
}

function SettingSwitch({
  id,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <div className="flex items-start gap-3">
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-describedby={`${id}-hint`}
      />
      <div className="grid gap-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {hint}
        </p>
      </div>
    </div>
  );
}

/** A run's results, every expectation with its outcome; one test's result when `caseId` is set. */
function RunDialog({
  params,
  agentId,
  run,
  latestRun,
  timeZone,
  onClose,
}: {
  params: TenantParams;
  agentId: string;
  run: { id: string; caseId?: string } | null;
  latestRun: AgentTestRunDetail | null;
  timeZone: string;
  onClose: () => void;
}) {
  const runId = run?.id ?? null;
  const detail = useQuery({
    queryKey: ['agent-test-run', agentId, runId],
    queryFn: async () => unwrap(await agentTestRunAction(params, agentId, runId)),
    enabled: runId !== null && runId !== latestRun?.id,
  });
  const data = runId !== null && runId === latestRun?.id ? latestRun : detail.data;
  const results = data?.results.filter((r) => !run?.caseId || r.caseId === run.caseId) ?? [];
  const single = run?.caseId ? results[0] : undefined;

  return (
    <Dialog open={run !== null} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{single ? single.name : 'Test run'}</DialogTitle>
          <DialogDescription>
            {data
              ? `${formatDateTime(data.createdAt, timeZone)} · ${TRIGGER_LABELS[data.trigger]}${
                  data.agentVersion === null ? '' : ` · v${data.agentVersion}`
                } · ${data.status === 'completed' ? agentTestRunLabel(data) : runResult(data)}`
              : 'Loading the results'}
          </DialogDescription>
        </DialogHeader>
        {detail.isError ? (
          <p role="alert" className="text-[13px] text-danger">
            {detail.error.message}
          </p>
        ) : !data ? (
          <p className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            Loading
          </p>
        ) : (
          <ul className="grid gap-3">
            {results.map((result) => (
              <ResultItem key={result.caseId} result={result} showName={!single} />
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ResultItem({ result, showName }: { result: AgentTestResultView; showName: boolean }) {
  return (
    <li className="grid gap-2 rounded-[10px] border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <TestResultBadge status={result.status} />
        {showName ? <span className="font-medium text-[13.5px]">{result.name}</span> : null}
        {result.action ? (
          <span className="text-[13px] text-muted-foreground">
            {AGENT_TEST_OBSERVED_LABELS[result.action]}
            {result.call ? (
              <>
                {' '}
                <code className="font-mono">{result.call.contract}</code>
              </>
            ) : null}
          </span>
        ) : null}
        <span className="ml-auto font-mono text-[12.5px] text-muted-foreground tabular-nums">
          {result.latencyMs === null ? null : `${formatTestSeconds(result.latencyMs)} · `}
          {formatMicroPence(result.costMicroPence)}
          {result.costUnknown ? ' (estimated)' : null}
        </span>
      </div>
      {result.reason ? <p className="text-[13px] text-muted-foreground">{result.reason}</p> : null}
      {result.reply ? (
        <blockquote className="whitespace-pre-wrap rounded-[10px] bg-muted px-3 py-2 text-[13.5px]">
          {result.reply}
        </blockquote>
      ) : null}
      {result.call ? (
        <pre className="max-h-48 overflow-auto rounded-[10px] bg-muted px-3 py-2 font-mono text-[12.5px]">
          {JSON.stringify(result.call.args, null, 2)}
        </pre>
      ) : null}
      {result.checks.length > 0 ? (
        <ul className="grid gap-1" aria-label="Expectations">
          {result.checks.map((check, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: checks are stored in order and never move.
            <li key={index} className="flex items-start gap-2 text-[13px]">
              {check.pass === true ? (
                <CircleCheck
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 flex-none text-success"
                />
              ) : check.pass === false ? (
                <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none text-danger" />
              ) : (
                <Sparkles
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 flex-none text-muted-foreground"
                />
              )}
              <span className="min-w-0">
                <span className="sr-only">
                  {check.pass === true
                    ? 'Met: '
                    : check.pass === false
                      ? 'Not met: '
                      : 'Not checked: '}
                </span>
                <span className="break-words">{check.label}</span>
                {check.detail ? (
                  <span className="block break-words text-muted-foreground">{check.detail}</span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
