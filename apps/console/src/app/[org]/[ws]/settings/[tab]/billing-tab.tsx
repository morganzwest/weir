'use client';

// Settings > Billing and usage (T7.9, FR-120, prototype gov-pages §4.5, D-42, D-159): this month's
// usage from the nightly count (no limits in v1), the plan with "Change plan" (Owner, sales-led)
// and the invoices finance recorded (Owner and Admin), each downloadable as a PDF drawn from the
// invoice record (D-285).

import type { BillingView } from '@weir/core';
import { PLAN_LABELS, PLAN_OPTIONS } from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from '@weir/ui';
import { Ban, CircleCheck, Clock, Download, Loader2, ReceiptText } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { requestPlanChangeAction } from '../../../../../actions/settings';

export interface BillingTabProps {
  params: { org: string; ws: string };
  billing: BillingView;
  canChangePlan: boolean;
  salesEmail: string;
}

const number = (n: number) => n.toLocaleString('en-GB');

function storage(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const pounds = (pence: number) =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(pence / 100);

function dateIn(iso: string, timeZone: string, withTime = false): string {
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(iso));
  }
}

const STATUS = {
  issued: { label: 'Issued', variant: 'info', icon: Clock },
  paid: { label: 'Paid', variant: 'success', icon: CircleCheck },
  void: { label: 'Void', variant: 'secondary', icon: Ban },
} as const;

export function BillingTab({ params, billing, canChangePlan, salesEmail }: BillingTabProps) {
  const [changing, setChanging] = useState(false);
  const usage = billing.usage;
  const meters = [
    { label: 'Events ingested', value: usage ? number(usage.events) : '–' },
    { label: 'Runs', value: usage ? number(usage.runs) : '–' },
    { label: 'Step executions', value: usage ? number(usage.steps) : '–' },
    { label: 'Model tokens', value: usage ? number(usage.tokens) : '–' },
    { label: 'Ledger storage', value: usage ? storage(usage.ledgerBytes) : '–' },
  ];
  const enterprise = billing.plan === 'enterprise';

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>
              <h2>Usage this month</h2>
            </CardTitle>
            <CardDescription>
              Resets on the 1st in {billing.timeZone.replaceAll('_', ' ')}. Model tokens are billed
              by your providers on your keys.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4">
          <dl className="grid grid-cols-2 gap-3">
            {meters.map((meter) => (
              <div key={meter.label} className="rounded-lg border p-3">
                <dt className="text-muted-foreground text-xs">{meter.label}</dt>
                <dd className="font-semibold text-lg tabular-nums">{meter.value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-muted-foreground text-xs">
            {usage
              ? `Updated ${dateIn(usage.computedAt, billing.timeZone, true)}. Counted nightly; test traffic is not counted.`
              : 'Usage is counted nightly. Figures appear after the first count.'}
          </p>
        </CardContent>
      </Card>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-5">
        <Card>
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>
                <h2>{billing.planLabel} plan</h2>
              </CardTitle>
              <CardDescription>
                {enterprise
                  ? 'Annual contract, invoiced monthly'
                  : 'Talk to us when you are ready to choose a plan.'}
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <ul className="grid list-disc gap-1 pl-5 text-sm">
              <li>Unlimited workspaces and agents</li>
              <li>Audit export and DSAR tooling</li>
              <li>Data stored in the EU (Ireland)</li>
            </ul>
            {billing.lastPlanRequest ? (
              <p className="mt-3 text-muted-foreground text-xs">
                Change to{' '}
                {PLAN_LABELS[billing.lastPlanRequest.plan as keyof typeof PLAN_LABELS] ??
                  billing.lastPlanRequest.plan}{' '}
                requested on {dateIn(billing.lastPlanRequest.at, billing.timeZone)}.
              </p>
            ) : null}
          </CardContent>
          {canChangePlan ? (
            <CardFooter className="border-t pt-4">
              <Button size="sm" variant="outline" onClick={() => setChanging(true)}>
                Change plan
              </Button>
            </CardFooter>
          ) : null}
        </Card>
        {billing.invoices ? (
          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>
                  <h2>Invoices</h2>
                </CardTitle>
                <CardDescription>
                  Finance emails each invoice to the owners. Download a PDF copy here.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent>
              {billing.invoices.length === 0 ? (
                <div className="grid justify-items-center gap-1 py-6 text-center">
                  <ReceiptText aria-hidden="true" className="size-6 text-muted-foreground" />
                  <h3 className="font-medium text-sm">No invoices yet</h3>
                  <p className="text-muted-foreground text-sm">
                    Invoices appear here once finance issues them.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Number</TableHead>
                        <TableHead>Issued</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>
                          <span className="sr-only">Download</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {billing.invoices.map((invoice) => {
                        const status = STATUS[invoice.status] ?? STATUS.issued;
                        const Icon = status.icon;
                        return (
                          <TableRow key={invoice.number}>
                            <TableCell className="whitespace-nowrap font-mono text-xs">
                              {invoice.number}
                            </TableCell>
                            <TableCell>{dateIn(invoice.issuedAt, billing.timeZone)}</TableCell>
                            <TableCell className="text-right tabular-nums">
                              {pounds(invoice.amountPence)}
                            </TableCell>
                            <TableCell>
                              <Badge variant={status.variant}>
                                <Icon aria-hidden="true" />
                                {status.label}
                              </Badge>
                            </TableCell>
                            <TableCell className="text-right">
                              <Button asChild size="icon" variant="ghost">
                                <a
                                  href={`/${encodeURIComponent(params.org)}/${encodeURIComponent(params.ws)}/settings/invoices/${encodeURIComponent(invoice.number)}`}
                                  download
                                  aria-label={`Download invoice ${invoice.number} as PDF`}
                                  title="Download PDF"
                                >
                                  <Download aria-hidden="true" />
                                </a>
                              </Button>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        ) : null}
      </div>
      <PlanDialog
        open={changing}
        onOpenChange={setChanging}
        params={params}
        salesEmail={salesEmail}
      />
    </div>
  );
}

function PlanDialog({
  open,
  onOpenChange,
  params,
  salesEmail,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: { org: string; ws: string };
  salesEmail: string;
}) {
  const router = useRouter();
  const base = useId();
  const [plan, setPlan] = useState<string>('business');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const result = await requestPlanChangeAction(params, { plan });
    setBusy(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Request sent', { description: 'Our team will contact the owners.' });
    onOpenChange(false);
    // Shows "Change to {plan} requested on {date}" on the plan card.
    router.refresh();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Talk to us about your plan</DialogTitle>
            <DialogDescription>
              Choose the plan you are interested in and we will be in touch. You can also email{' '}
              <a className="underline" href={`mailto:${salesEmail}`}>
                {salesEmail}
              </a>
              .
            </DialogDescription>
          </DialogHeader>
          <RadioGroup value={plan} onValueChange={setPlan} aria-label="Plan" className="grid gap-2">
            {PLAN_OPTIONS.map((option) => (
              <div key={option.value} className="flex items-start gap-3 rounded-lg border p-3">
                <RadioGroupItem
                  id={`${base}-${option.value}`}
                  value={option.value}
                  className="mt-0.5"
                />
                <Label htmlFor={`${base}-${option.value}`} className="grid gap-0.5 font-normal">
                  <span className="font-medium">{PLAN_LABELS[option.value]}</span>
                  <span className="text-muted-foreground text-sm">{option.description}</span>
                </Label>
              </div>
            ))}
          </RadioGroup>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Send request
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
