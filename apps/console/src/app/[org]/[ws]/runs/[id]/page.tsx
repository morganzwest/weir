// Run (T2.8, T2.9, SPEC FR-75, FR-78, prototype main-pages.md §6, D-105, D-109). The server renders
// the run, its steps, its causation trace and its ledger entries; the client view keeps them live
// and offers the run actions the person's role allows (SPEC §2.1 `runs:operate`; the services
// check again).

import { can } from '@weir/auth';
import { type CausationTrace, getCausationTrace, getRun, listRunLedger } from '@weir/core';
import { isWeirError, RUN_STEP_PARAM } from '@weir/schemas';
import type { Metadata } from 'next';
import { getTenantContext } from '../../../../../server/tenant-context';
import { RunNotFound } from './run-not-found';
import { RunView } from './run-view';

export async function generateMetadata({
  params,
}: PageProps<'/[org]/[ws]/runs/[id]'>): Promise<Metadata> {
  const { id } = await params;
  return { title: id.length <= 100 ? `Run ${id}` : 'Run' };
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

async function load<T>(loader: () => Promise<T>): Promise<T | null> {
  try {
    return await loader();
  } catch (error) {
    if (isWeirError(error) && error.code === 'not_found') return null;
    throw error;
  }
}

export default async function RunPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/runs/[id]'>) {
  const ctx = await getTenantContext(params);
  const { org, ws, id } = await params;
  const base = `/${encodeURIComponent(ctx.org.slug)}/${encodeURIComponent(ctx.workspace.id)}`;
  const loaded = await load(() => Promise.all([getRun(ctx, id), listRunLedger(ctx, id)]));
  if (!loaded) return <RunNotFound base={base} />;
  const [run, ledger] = loaded;
  // The trace needs the run's correlation; a failure here only costs the server render.
  const trace: CausationTrace | undefined = await getCausationTrace(ctx, run.correlationId).catch(
    () => undefined,
  );
  const step = first((await searchParams)[RUN_STEP_PARAM]);

  return (
    <RunView
      params={{ org, ws }}
      base={base}
      workspaceId={ctx.workspace.id}
      timeZone={ctx.org.timeZone}
      canOperate={can(ctx, 'runs:operate')}
      initialRun={run}
      initialLedger={ledger}
      initialTrace={trace}
      initialStepId={step && step.length <= 100 ? step : null}
    />
  );
}
