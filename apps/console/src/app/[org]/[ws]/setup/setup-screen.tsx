'use client';

// Setup guide screen (R4, approved onboarding mockup with the owner's changes, D-210): the welcome
// (four choices) and the guided setup: a step rail with each step's state, a progress bar, the
// step's one-line why and content, and Back, Do this later, the primary action and Exit setup.
// Progress is re-read from the server after every change and every few seconds (indexing and
// playground turns finish in the background).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SetupProgress, SetupStepKey } from '@weir/core';
import { Badge, Button, cn, Progress, toast } from '@weir/ui';
import { Check, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  type SetupChangeInput,
  setupChangeAction,
  setupProgressAction,
} from '../../../../actions/setup';
import {
  SETUP_COPY,
  SETUP_STEPS,
  STEP_STATE_LABEL,
  setupStepCopy,
  setupStepIndex,
} from '../../../../lib/setup/steps';
import {
  AgentPanel,
  ContractPanel,
  FlowPanel,
  KnowledgePanel,
  ProviderPanel,
  type SetupData,
  SystemsPanel,
  TeamPanel,
  TryPanel,
} from './step-panels';
import { SetupWelcome } from './welcome';

export interface SetupAbilities extends Record<SetupStepKey, boolean> {
  sample: boolean;
}

const PANELS: Record<
  SetupStepKey,
  (props: { data: SetupData; canAct: boolean; onChanged: () => void }) => ReactNode
> = {
  provider: ProviderPanel,
  knowledge: KnowledgePanel,
  systems: SystemsPanel,
  contract: ContractPanel,
  agent: AgentPanel,
  flow: FlowPanel,
  try: TryPanel,
  team: TeamPanel,
};

export function SetupScreen({
  initialProgress,
  initialStep,
  welcome,
  abilities,
  ...data
}: SetupData & {
  initialProgress: SetupProgress;
  initialStep: SetupStepKey | null;
  welcome: boolean;
  abilities: SetupAbilities;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const key = ['setup', 'progress', data.params.org, data.params.ws];
  const progress = useQuery({
    queryKey: key,
    queryFn: async () => {
      const result = await setupProgressAction(data.params);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    initialData: initialProgress,
    refetchInterval: 5000,
  });
  const current = progress.data;
  const [screen, setScreen] = useState<'welcome' | 'guide'>(welcome ? 'welcome' : 'guide');
  const [step, setStep] = useState<SetupStepKey>(initialStep ?? current.next ?? 'provider');
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Keep the URL on the step, so a reload or the browser's Back returns to it.
  useEffect(() => {
    if (screen !== 'guide') return;
    const url = new URL(window.location.href);
    url.searchParams.set('step', step);
    url.searchParams.delete('welcome');
    window.history.replaceState(null, '', url);
  }, [screen, step]);

  const store = (value: SetupProgress) => queryClient.setQueryData(key, value);

  // Opening the guide (Setup guide in the account menu, Continue setup) brings a hidden one back
  // to Overview (R4.4).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival.
  useEffect(() => {
    if (!initialProgress.guideHidden) return;
    void setupChangeAction(data.params, { kind: 'show_guide' }).then((result) => {
      if (result.ok) store(result.value);
    });
  }, []);
  const change = async (input: SetupChangeInput) => {
    const result = await setupChangeAction(data.params, input);
    if (result.ok) store(result.value);
    else toast.error(result.error);
    return result.ok;
  };
  const refresh = () => {
    void progress.refetch();
    router.refresh();
  };
  const goTo = (next: SetupStepKey) => {
    setStep(next);
    setScreen('guide');
    requestAnimationFrame(() => headingRef.current?.focus());
  };
  const exit = () => router.push(`${data.base}/overview`);

  if (screen === 'welcome') {
    return (
      <SetupWelcome
        params={data.params}
        base={data.base}
        canSample={abilities.sample}
        firstStep={current.next ?? 'provider'}
      />
    );
  }

  const index = setupStepIndex(step);
  const copy = setupStepCopy(step);
  const state = current.steps.find((s) => s.key === step);
  const isLast = index === SETUP_STEPS.length - 1;
  const nextKey = SETUP_STEPS[index + 1]?.key ?? null;
  const advance = () => (nextKey ? goTo(nextKey) : exit());
  const Panel = PANELS[step];

  return (
    <div className="grid gap-6 lg:grid-cols-[17rem_minmax(0,1fr)]">
      <nav aria-label="Setup steps" className="grid content-start gap-3">
        <div className="flex items-baseline justify-between gap-2">
          <h1 className="font-heading font-semibold text-lg">{SETUP_COPY.railTitle}</h1>
          <span className="text-muted-foreground text-sm">
            {current.done} of {current.total}
          </span>
        </div>
        <Progress
          aria-label="Setup progress"
          value={(current.done / current.total) * 100}
          className="h-1.5"
        />
        <ol className="grid gap-1">
          {current.steps.map((s, i) => {
            const isCurrent = s.key === step;
            const label = isCurrent && s.state !== 'done' ? 'current' : s.state;
            return (
              <li key={s.key}>
                <button
                  type="button"
                  onClick={() => goTo(s.key)}
                  aria-current={isCurrent ? 'step' : undefined}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isCurrent && 'bg-nav-current text-nav-current-foreground hover:bg-nav-current',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-6 flex-none place-items-center rounded-full border font-mono text-xs',
                      s.state === 'done' && 'border-success bg-success-bg text-success',
                    )}
                  >
                    {s.state === 'done' ? <Check className="size-3.5" /> : i + 1}
                  </span>
                  <span className="grid min-w-0">
                    <span className="truncate font-medium">
                      {setupStepCopy(s.key).title}
                      {s.optional ? (
                        <span className="font-normal opacity-80"> ({SETUP_COPY.optional})</span>
                      ) : null}
                    </span>
                    <span className="text-xs opacity-80">{STEP_STATE_LABEL[label]}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <section aria-labelledby="setup-step-title" className="grid content-start gap-5">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-mono text-muted-foreground text-xs uppercase tracking-wide">
            Step {index + 1} of {SETUP_STEPS.length}
          </span>
          {state?.optional ? <Badge variant="outline">{SETUP_COPY.optional}</Badge> : null}
          {state?.state === 'done' ? (
            <Badge variant="success">
              <Check aria-hidden="true" />
              Done
            </Badge>
          ) : null}
          <Button variant="ghost" size="sm" className="ml-auto" onClick={exit}>
            <X aria-hidden="true" />
            {SETUP_COPY.exit}
          </Button>
        </div>
        <div className="grid gap-1">
          <h2
            id="setup-step-title"
            ref={headingRef}
            tabIndex={-1}
            className="font-heading font-semibold text-2xl tracking-tight focus:outline-none"
          >
            {copy.title}
          </h2>
          <p className="text-muted-foreground">{copy.why}</p>
        </div>
        <Panel data={data} canAct={abilities[step]} onChanged={refresh} />
        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <Button
            variant="outline"
            disabled={index === 0}
            onClick={() => goTo(SETUP_STEPS[index - 1]?.key ?? step)}
          >
            {SETUP_COPY.back}
          </Button>
          <span className="flex-1" />
          {state?.state !== 'done' ? (
            <Button
              variant="ghost"
              onClick={async () => {
                if (await change({ kind: 'skip', step })) advance();
              }}
            >
              {SETUP_COPY.later}
            </Button>
          ) : null}
          <Button
            onClick={async () => {
              if (state?.state === 'skipped') await change({ kind: 'unskip', step });
              advance();
            }}
          >
            {isLast ? SETUP_COPY.finish : SETUP_COPY.continue}
          </Button>
        </div>
      </section>
    </div>
  );
}
