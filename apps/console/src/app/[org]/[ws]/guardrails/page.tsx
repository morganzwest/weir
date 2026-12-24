// Guardrails (T6.1, SPEC FR-100..104, prototype gov-pages §2, D-144). The server renders the policy
// settings, the agent budgets and the recent interventions; the client view edits them and keeps
// the right column live. Controls follow the role (`policies:write`, `agents:write`); the services
// check again.

import { can } from '@weir/auth';
import { getPolicySettings, listAgentRows, listInterventions } from '@weir/core';
import type { Metadata } from 'next';
import { workspaceBase } from '../../../../lib/console-nav';
import { getTenantContext } from '../../../../server/tenant-context';
import { GuardrailsView } from './guardrails-view';

export const metadata: Metadata = { title: 'Guardrails' };

export default async function GuardrailsPage({ params }: PageProps<'/[org]/[ws]/guardrails'>) {
  const ctx = await getTenantContext(params);
  const [policy, budgets, interventions] = await Promise.all([
    getPolicySettings(ctx),
    listAgentRows(ctx, ctx.workspace.id),
    listInterventions(ctx),
  ]);
  const { org, ws } = await params;
  return (
    <GuardrailsView
      params={{ org, ws }}
      base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
      workspaceId={ctx.workspace.id}
      canEditPolicies={can(ctx, 'policies:write')}
      canEditBudgets={can(ctx, 'agents:write')}
      initialPolicy={policy}
      initialSide={{ budgets, interventions }}
      timeZone={ctx.org.timeZone}
    />
  );
}
