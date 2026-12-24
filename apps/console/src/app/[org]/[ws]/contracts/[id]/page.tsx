// Contract (T3.2, SPEC FR-30..33, prototype agents-pages §5, D-115, D-119). The server renders the
// contract, its versions, who may call it and its recent calls; the client view keeps them live
// and offers the actions the person's role allows (SPEC §2.1; the services check again).

import { can } from '@weir/auth';
import { getContractPage, listContractCalls, listEventNames } from '@weir/core';
import { isWeirError } from '@weir/schemas';
import type { Metadata } from 'next';
import { cache } from 'react';
import { BreadcrumbLabel } from '../../../../../components/shell/breadcrumb-label';
import { workspaceBase } from '../../../../../lib/console-nav';
import { publicApiUrl } from '../../../../../server/public-api-url';
import { getTenantContext } from '../../../../../server/tenant-context';
import { ContractNotFound } from './contract-not-found';
import { ContractView } from './contract-view';
import { contractTab } from './tabs';

// One read per request: generateMetadata and the page share it (React `cache`).
const loadContract = cache(async (org: string, ws: string, id: string) => {
  const ctx = await getTenantContext({ org, ws });
  return load(() => getContractPage(ctx, ctx.workspace.id, id));
});

async function load<T>(loader: () => Promise<T>): Promise<T | null> {
  try {
    return await loader();
  } catch (error) {
    if (isWeirError(error) && error.code === 'not_found') return null;
    throw error;
  }
}

export async function generateMetadata({
  params,
}: PageProps<'/[org]/[ws]/contracts/[id]'>): Promise<Metadata> {
  const { org, ws, id } = await params;
  const page = await loadContract(org, ws, id);
  return { title: page ? page.contract.name : 'Contract not found' };
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function ContractRoute({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/contracts/[id]'>) {
  const ctx = await getTenantContext(params);
  const { org, ws, id } = await params;
  const base = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const canSend = can(ctx, 'events:send');
  const loaded = await load(() =>
    Promise.all([
      loadContract(org, ws, id),
      listContractCalls(ctx, ctx.workspace.id, id),
      canSend ? listEventNames(ctx) : Promise.resolve([]),
    ]),
  );
  if (!loaded) return <ContractNotFound base={base} />;
  const [page, calls, names] = loaded;
  if (!page) return <ContractNotFound base={base} />;
  const tab = first((await searchParams).tab);

  return (
    <>
      <BreadcrumbLabel label={page.contract.name} />
      <ContractView
        params={{ org, ws }}
        base={base}
        workspaceId={ctx.workspace.id}
        timeZone={ctx.org.timeZone}
        apiBaseUrl={publicApiUrl()}
        can={{
          publish: can(ctx, 'contracts:publish'),
          write: can(ctx, 'contracts:write'),
          manageKeys: can(ctx, 'api_keys:manage'),
          send: canSend,
        }}
        knownNames={names}
        initialPage={page}
        initialCalls={calls}
        initialTab={contractTab(tab)}
      />
    </>
  );
}
