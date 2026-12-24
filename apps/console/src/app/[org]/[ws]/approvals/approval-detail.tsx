'use client';

// The approval detail card (T4.2, SPEC FR-81, FR-82, prototype main-pages.md §7, D-132, D-135, D-314):
// risk and state badges, the title, the step, flow and run, the agent's recommendation, the
// context, what happens if approved or rejected, then either the comment and the decision buttons
// (for people whose role may decide it) or the decision that was made. A pending approval the
// reader may decide can be delegated to another member (D-279); badges say who has it and whom the
// reader covers for (D-280). While focus is inside the
// card a live refresh does not replace what it shows, so a comment being typed survives.

import type { ApprovalDetail } from '@weir/core';
import { APPROVAL_COPY, approvalPastSla } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  cn,
  Label,
  RiskBadge,
  SourceLabel,
  StatusBadge,
  Textarea,
  toast,
} from '@weir/ui';
import { Bot, Check, CircleCheck, CircleX, Forward, Loader2, Lock, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useId, useRef, useState } from 'react';
import { decideApprovalAction } from '../../../../actions/approvals';
import { type FieldDraft, fieldDraftOf, fieldErrors } from '../../../../lib/approvals/fields';
import { deciderName, slaText } from '../../../../lib/approvals/inbox';
import { formatDateTime } from '../../../../lib/events/format';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';
import { ApprovalDetailsText, ApprovalFieldInputs, ApprovalFieldValues } from './approval-fields';
import { DelegateDialog, DelegationBadges } from './delegation';

/** Prototype copy for a reject without a comment (shown before the request is sent). */
const REJECT_NEEDS_COMMENT =
  'Add a reason so the guest reply and audit trail explain the decision.';

type Decision = 'approved' | 'rejected';

/** Who may decide (mon#12): the required role and the roles above it. */
function deciderLabel(role: string): string {
  if (role === 'owner') return 'Owner';
  if (role === 'admin') return 'Admin or owner';
  return 'Approver, admin or owner';
}

export function ApprovalDetailCard({
  detail: live,
  params,
  base,
  timeZone,
  onDecided,
  onStale,
}: {
  detail: ApprovalDetail;
  params: TenantParams;
  base: string;
  timeZone: string;
  /** The decision was recorded: move on to the next item. */
  onDecided: (id: string) => void;
  /** Someone else changed it: refetch. */
  onStale: () => void;
}) {
  const router = useRouter();
  const [focusInside, setFocusInside] = useState(false);
  // Frozen while focus is inside (prototype: the detail is not re-rendered then).
  const frozen = useRef(live);
  if (!focusInside || frozen.current.id !== live.id) frozen.current = live;
  const detail = frozen.current;

  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Decision | null>(null);
  const [delegating, setDelegating] = useState(false);
  // D-314: the editable fields, prefilled; reset when another approval is shown.
  const [draft, setDraft] = useState<{ id: string; values: FieldDraft }>(() => ({
    id: detail.id,
    values: fieldDraftOf(detail.fields),
  }));
  const values = draft.id === detail.id ? draft.values : fieldDraftOf(detail.fields);
  const [triedApprove, setTriedApprove] = useState(false);
  const [serverFieldErrors, setServerFieldErrors] = useState<Record<string, string>>({});
  const fieldErrorsShown =
    triedApprove && detail.fields.length > 0
      ? { ...fieldErrors(detail.fields, values), ...serverFieldErrors }
      : {};
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const commentId = useId();
  const errorId = useId();
  const pending = detail.status === 'pending';
  const now = useNow(pending, 30_000);
  const pastSla = approvalPastSla(detail, now);
  const runHref = `${base}/runs/${encodeURIComponent(detail.runId)}`;

  async function decide(decision: Decision) {
    if (busy) return;
    const text = comment.trim();
    if (decision === 'rejected' && text === '') {
      setError(REJECT_NEEDS_COMMENT);
      commentRef.current?.focus();
      return;
    }
    if (decision === 'approved' && detail.fields.length > 0) {
      setTriedApprove(true);
      if (Object.keys(fieldErrors(detail.fields, values)).length > 0) {
        document
          .querySelector<HTMLElement>(`[data-approval-detail="${detail.id}"] [aria-invalid="true"]`)
          ?.focus();
        return;
      }
    }
    setError(null);
    setBusy(decision);
    const result = await decideApprovalAction(params, detail.id, {
      decision,
      ...(text ? { comment: text } : {}),
      ...(decision === 'approved' && detail.fields.length > 0 ? { values } : {}),
    });
    setBusy(null);
    if (result.ok) {
      toast.success(decision === 'approved' ? 'Approved' : 'Rejected', {
        description: `${detail.flowName} resumed. Decision recorded on the ledger.`,
        action: { label: 'View run', onClick: () => router.push(runHref) },
      });
      setFocusInside(false);
      onDecided(detail.id);
      return;
    }
    if (result.code === 'invalid' && result.fields?.comment) {
      setError(result.fields.comment);
      commentRef.current?.focus();
      return;
    }
    if (result.code === 'invalid' && result.fields) {
      const byKey: Record<string, string> = {};
      for (const [path, message] of Object.entries(result.fields)) {
        if (path.startsWith('values.')) byKey[path.slice('values.'.length)] = message;
      }
      if (Object.keys(byKey).length > 0) {
        setServerFieldErrors(byKey);
        return;
      }
    }
    if (result.code === 'conflict' && result.error === APPROVAL_COPY.alreadyDecided) {
      toast.error('Already decided', { description: 'Someone else decided this a moment ago.' });
    } else {
      toast.error('Could not record the decision', { description: result.error });
    }
    setFocusInside(false);
    onStale();
  }

  return (
    <Card
      data-approval-detail={detail.id}
      onFocus={() => setFocusInside(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusInside(false);
      }}
    >
      <div className="border-b px-5 pt-4 pb-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <RiskBadge risk={detail.risk} />
          {pending ? null : <StatusBadge status={detail.status} />}
          {pastSla ? <StatusBadge status="sla_breached" /> : null}
          {detail.test ? <Badge variant="outline">Test</Badge> : null}
          {pending ? <DelegationBadges item={detail} /> : null}
        </div>
        <h2 className="mt-2 break-words font-semibold text-lg tracking-[-0.02em]">
          {detail.title}
        </h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          {detail.stepName} in{' '}
          {detail.flowDeleted ? (
            <span className="text-foreground">{detail.flowName} (deleted)</span>
          ) : (
            <Link
              href={`${base}/flows/${encodeURIComponent(detail.flowId)}`}
              className="rounded-sm text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {detail.flowName}
            </Link>
          )}{' '}
          · run{' '}
          <Link
            href={runHref}
            className="rounded-sm font-mono text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {detail.runId}
          </Link>
        </p>
      </div>

      <CardContent className="flex flex-col gap-4">
        {detail.recommendation ? (
          <Alert variant="agent" role="note" data-recommendation>
            <Bot aria-hidden="true" />
            <AlertTitle>
              {detail.recommendation.agentName ?? detail.recommendation.stepName} recommends{' '}
              <code className="rounded bg-background/60 px-1 font-mono text-[12.5px]">
                {detail.recommendation.decision}
              </code>
            </AlertTitle>
            {detail.recommendation.reason ? (
              <AlertDescription className="text-foreground">
                <p>{detail.recommendation.reason}</p>
              </AlertDescription>
            ) : null}
          </Alert>
        ) : null}

        {detail.details ? <ApprovalDetailsText text={detail.details} /> : null}

        {detail.fields.length > 0 && pending && detail.canDecide ? (
          <ApprovalFieldInputs
            fields={detail.fields}
            draft={values}
            errors={fieldErrorsShown}
            disabled={busy !== null}
            onChange={(key, value) => {
              setDraft({ id: detail.id, values: { ...values, [key]: value } });
              if (serverFieldErrors[key]) {
                setServerFieldErrors(({ [key]: _gone, ...rest }) => rest);
              }
            }}
          />
        ) : null}
        {detail.fields.length > 0 && !(pending && detail.canDecide) ? (
          <ApprovalFieldValues
            fields={detail.fields}
            values={detail.status === 'approved' ? detail.values : null}
          />
        ) : null}

        <KeyValues>
          {detail.context.map((row) => (
            <KeyValue key={row.label} label={row.label}>
              {row.value}
            </KeyValue>
          ))}
          <KeyValue label="Requested by">
            {detail.requestedBy ? (
              <SourceLabel
                kind="agent"
                label={detail.requestedBy.agentName ?? 'Deleted agent'}
                className="-my-0.5"
              />
            ) : (
              'System'
            )}
          </KeyValue>
          <KeyValue label="Decided by">{deciderLabel(detail.role)}</KeyValue>
          {pending && detail.delegatedToName ? (
            <KeyValue label="Delegated to">
              {detail.delegatedToYou ? 'You' : detail.delegatedToName}
              {detail.delegatedByName ? ` (by ${detail.delegatedByName})` : ''}
            </KeyValue>
          ) : null}
          <KeyValue label="Waiting since">
            <time dateTime={detail.createdAt}>{formatDateTime(detail.createdAt, timeZone)}</time>{' '}
            (SLA {slaText(detail.sla)})
          </KeyValue>
        </KeyValues>

        <div className="grid gap-3 sm:grid-cols-2">
          <Outcome
            icon={<CircleCheck aria-hidden="true" className="text-success" />}
            title="If approved"
            text={detail.outcomes.approved ?? 'Run completes'}
          />
          <Outcome
            icon={<CircleX aria-hidden="true" className="text-danger" />}
            title="If rejected"
            text={detail.outcomes.rejected ?? 'Run ends as rejected'}
          />
        </div>

        {pending && detail.canDecide ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={commentId}>
              Comment{' '}
              <span className="font-normal text-muted-foreground">
                (kept with the approval; only a fingerprint goes on the ledger)
              </span>
            </Label>
            <Textarea
              id={commentId}
              ref={commentRef}
              rows={3}
              maxLength={2000}
              placeholder="Optional for approval, required to reject"
              value={comment}
              onChange={(e) => {
                setComment(e.target.value);
                if (error) setError(null);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
            {error ? (
              <p id={errorId} className="text-[13px] text-danger">
                {error}
              </p>
            ) : null}
          </div>
        ) : null}

        {pending && !detail.canDecide ? (
          <Alert role="note">
            <Lock aria-hidden="true" />
            <AlertTitle>You cannot decide this approval</AlertTitle>
            <AlertDescription className="text-muted-foreground">
              {detail.decideBlocked ?? APPROVAL_COPY.roleRequired('approver')}
            </AlertDescription>
          </Alert>
        ) : null}

        {pending ? null : (
          <KeyValues className="border-t pt-4">
            <KeyValue label="Decision">
              <StatusBadge status={detail.status} />
            </KeyValue>
            <KeyValue label="By">{deciderName(detail)}</KeyValue>
            <KeyValue label="When">
              {detail.decidedAt ? (
                <time dateTime={detail.decidedAt}>
                  {formatDateTime(detail.decidedAt, timeZone)}
                </time>
              ) : (
                '–'
              )}
            </KeyValue>
            <KeyValue label="Comment">
              <span className="whitespace-pre-wrap break-words">{detail.comment || '–'}</span>
            </KeyValue>
          </KeyValues>
        )}
      </CardContent>

      {pending && detail.canDecide ? (
        <CardFooter>
          {detail.canDelegate ? (
            <>
              <Button
                variant="ghost"
                className="mr-auto"
                onClick={() => setDelegating(true)}
                disabled={busy !== null}
              >
                <Forward aria-hidden="true" />
                Delegate
              </Button>
              <DelegateDialog
                open={delegating}
                onOpenChange={setDelegating}
                params={params}
                approvalId={detail.id}
                current={detail.delegatedToYou ? 'you' : detail.delegatedToName}
                onDelegated={() => {
                  setFocusInside(false);
                  onStale();
                }}
              />
            </>
          ) : null}
          <Button
            variant="outline"
            onClick={() => void decide('rejected')}
            disabled={busy !== null}
            aria-disabled={busy !== null}
          >
            {busy === 'rejected' ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <X aria-hidden="true" />
            )}
            Reject
          </Button>
          <Button
            onClick={() => void decide('approved')}
            disabled={busy !== null}
            aria-disabled={busy !== null}
          >
            {busy === 'approved' ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Check aria-hidden="true" />
            )}
            Approve
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}

function KeyValues({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <dl
      className={cn(
        'grid grid-cols-[minmax(110px,max-content)_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13.5px]',
        className,
      )}
    >
      {children}
    </dl>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Outcome({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <div className="flex gap-2.5 rounded-lg border px-3.5 py-3 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:flex-none">
      {icon}
      <div className="min-w-0">
        <div className="font-semibold text-[13.5px]">{title}</div>
        <p className="break-words text-[13px] text-muted-foreground">{text}</p>
      </div>
    </div>
  );
}
