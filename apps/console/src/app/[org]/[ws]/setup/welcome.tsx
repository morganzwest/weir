'use client';

// The setup welcome (R4.1, D-210): shown once to the first Owner of a new organisation, on Overview
// right after sign-up, and on /setup until answered. Four choices: Guided setup, Start with a
// sample (Owners and Admins), Build my own and Skip for now. Any choice marks it seen.

import { Badge, cn, toast } from '@weir/ui';
import { Compass, Loader2, Package, PencilRuler, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { loadSampleKitAction, setupChangeAction } from '../../../../actions/setup';
import { SETUP_COPY } from '../../../../lib/setup/steps';
import type { TenantParams } from '../../../../server/tenant-context';

interface Choice {
  copy: { badge: string; title: string; body: string };
  icon: ReactNode;
  primary: boolean;
  run: () => Promise<void>;
}

export function SetupWelcome({
  params,
  base,
  canSample,
  firstStep,
}: {
  params: TenantParams;
  base: string;
  canSample: boolean;
  /** Where Guided setup starts: the first step not done. */
  firstStep: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const seen = async () => {
    const result = await setupChangeAction(params, { kind: 'welcome_seen' });
    if (!result.ok) toast.error(result.error);
    return result.ok;
  };
  const guide = (step: string) => router.push(`${base}/setup?step=${step}`);
  const choices: Choice[] = [
    {
      copy: SETUP_COPY.guided,
      icon: <Compass />,
      primary: true,
      run: async () => {
        if (await seen()) guide(firstStep);
      },
    },
    ...(canSample
      ? [
          {
            copy: SETUP_COPY.sample,
            icon: <Package />,
            primary: false,
            run: async () => {
              const loading = toast.loading(SETUP_COPY.sampleLoading);
              const result = await loadSampleKitAction(params);
              toast.dismiss(loading);
              if (!result.ok) {
                toast.error(result.error);
                return;
              }
              toast.success(SETUP_COPY.sampleLoaded);
              guide('provider');
            },
          },
        ]
      : []),
    {
      copy: SETUP_COPY.custom,
      icon: <PencilRuler />,
      primary: false,
      run: async () => {
        if (await seen()) guide('provider');
      },
    },
    {
      copy: SETUP_COPY.skip,
      icon: <X />,
      primary: false,
      run: async () => {
        if (!(await seen())) return;
        router.push(`${base}/overview`);
        router.refresh();
      },
    },
  ];
  return (
    <div className="mx-auto grid w-full max-w-4xl gap-8 py-6">
      <div className="grid gap-3">
        <p className="font-mono text-muted-foreground text-xs uppercase tracking-wide">
          {SETUP_COPY.welcomeEyebrow}
        </p>
        <h1 className="font-heading font-bold text-3xl tracking-tight sm:text-4xl">
          {SETUP_COPY.welcomeTitle}
        </h1>
        <p className="max-w-2xl text-muted-foreground">{SETUP_COPY.welcomeBody}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {choices.map(({ copy, icon, primary, run }) => (
          <button
            key={copy.title}
            type="button"
            disabled={busy !== null}
            onClick={async () => {
              setBusy(copy.title);
              try {
                await run();
              } finally {
                setBusy(null);
              }
            }}
            className={cn(
              'flex min-h-32 flex-col gap-2 rounded-xl border bg-card p-5 text-left transition-colors hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60',
              primary && 'border-2 border-primary',
            )}
          >
            <span className="flex items-center gap-2">
              <span aria-hidden="true" className="text-muted-foreground [&_svg]:size-4">
                {busy === copy.title ? <Loader2 className="animate-spin" /> : icon}
              </span>
              <Badge variant={primary ? 'default' : 'outline'}>{copy.badge}</Badge>
            </span>
            <span className="font-heading font-semibold text-lg">{copy.title}</span>
            <span className="text-muted-foreground text-sm">{copy.body}</span>
          </button>
        ))}
      </div>
      <p className="text-muted-foreground text-sm">{SETUP_COPY.welcomeFooter}</p>
    </div>
  );
}
