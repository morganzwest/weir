'use client';

// "Finish setting up Weir" on Overview (R4.4, D-210): progress, "N of 8 done", the next step,
// Continue setup and Hide guide (with an Undo toast). It goes away by itself once every required
// step is done; the account menu's Setup guide brings a hidden guide back.

import type { SetupProgress } from '@weir/core';
import { Button, Card, CardContent, cn, Progress, toast, withActionDuration } from '@weir/ui';
import { Check } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { setupChangeAction } from '../../../../actions/setup';
import {
  nextStepSentence,
  SETUP_COPY,
  STEP_STATE_LABEL,
  setupStepCopy,
} from '../../../../lib/setup/steps';
import type { TenantParams } from '../../../../server/tenant-context';

export function SetupCard({
  params,
  base,
  progress,
}: {
  params: TenantParams;
  base: string;
  progress: SetupProgress;
}) {
  const router = useRouter();
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  const hide = async () => {
    setHidden(true);
    const result = await setupChangeAction(params, { kind: 'hide_guide' });
    if (!result.ok) {
      setHidden(false);
      toast.error(result.error);
      return;
    }
    toast(
      SETUP_COPY.hiddenToast,
      withActionDuration({
        action: {
          label: SETUP_COPY.undo,
          onClick: async () => {
            const undo = await setupChangeAction(params, { kind: 'show_guide' });
            if (undo.ok) setHidden(false);
            router.refresh();
          },
        },
      }),
    );
  };
  return (
    <Card data-setup-guide aria-labelledby="setup-card-title">
      <CardContent className="grid gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <h2 id="setup-card-title" className="font-heading font-semibold text-lg">
              {SETUP_COPY.cardTitle}
            </h2>
            <p className="text-muted-foreground text-sm">
              {nextStepSentence(progress.done, progress.total, progress.next)}
            </p>
          </div>
          <Button asChild>
            <Link href={`${base}/setup${progress.next ? `?step=${progress.next}` : ''}`}>
              {SETUP_COPY.continueSetup}
            </Link>
          </Button>
          <Button variant="ghost" onClick={() => void hide()}>
            {SETUP_COPY.hideGuide}
          </Button>
        </div>
        <Progress
          aria-label="Setup progress"
          value={(progress.done / progress.total) * 100}
          className="h-1.5"
        />
        <ol aria-label="Setup steps" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {progress.steps.map((step, i) => (
            <li key={step.key} data-step={step.key}>
              <Link
                href={`${base}/setup?step=${step.key}`}
                className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'grid size-5 flex-none place-items-center rounded-full border font-mono text-[11px]',
                    step.state === 'done' && 'border-success bg-success-bg text-success',
                  )}
                >
                  {step.state === 'done' ? <Check className="size-3" /> : i + 1}
                </span>
                <span className="grid min-w-0">
                  <span className="truncate">{setupStepCopy(step.key).title}</span>
                  <span className="text-muted-foreground text-xs">
                    {STEP_STATE_LABEL[step.state]}
                    {step.optional ? `, ${SETUP_COPY.optional.toLowerCase()}` : ''}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}
