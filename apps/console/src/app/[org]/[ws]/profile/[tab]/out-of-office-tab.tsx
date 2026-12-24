'use client';

// Profile > Out of office (D-280): the member's away days (in the organisation's time zone) and
// the colleague who covers for them. While the cover is active, approvals that would reach the
// member also reach the cover, and the cover may decide them. Ending a cover asks first.

import type { OutOfOfficeView } from '@weir/core';
import { COVER_COPY, type CoverState, formatDay } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { CalendarClock, CircleCheck, Info, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { endOwnCoverAction, saveOutOfOfficeAction } from '../../../../../actions/alerts';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';

const ROLE_LABELS: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  approver: 'Approver',
};

/** Active or upcoming, as icon and word. */
export function CoverStateBadge({ state }: { state: CoverState }) {
  return state === 'active' ? (
    <Badge variant="success">
      <CircleCheck aria-hidden="true" />
      {COVER_COPY.states.active}
    </Badge>
  ) : (
    <Badge variant="info">
      <CalendarClock aria-hidden="true" />
      {COVER_COPY.states[state]}
    </Badge>
  );
}

export function OutOfOfficeTab({
  params,
  initial,
}: {
  params: TenantParams;
  initial: OutOfOfficeView;
}) {
  const router = useRouter();
  const id = useId();
  const field = (name: string) => `${id}-${name}`;
  const cover = initial.cover;
  const [startsOn, setStartsOn] = useState(cover?.startsOn ?? initial.today);
  const [endsOn, setEndsOn] = useState(cover?.endsOn ?? '');
  const [coverUserId, setCoverUserId] = useState(cover?.coverUserId ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [ending, setEnding] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);

  if (!initial.canCover) {
    return (
      <Alert role="note" className="max-w-[760px]">
        <Info aria-hidden="true" />
        <AlertDescription>{COVER_COPY.cannotDecide}</AlertDescription>
      </Alert>
    );
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const next: Record<string, string> = {};
    if (!startsOn) next.startsOn = COVER_COPY.day;
    if (!endsOn) next.endsOn = COVER_COPY.day;
    if (!coverUserId) next.coverUserId = COVER_COPY.chooseCover;
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setSaving(true);
    const result = await saveOutOfOfficeAction(params, { coverUserId, startsOn, endsOn });
    setSaving(false);
    if (result.ok) {
      toast.success(COVER_COPY.saved, {
        description: `${result.value.coverName} covers for you from ${formatDay(result.value.startsOn)} to ${formatDay(result.value.endsOn)}.`,
      });
      router.refresh();
      return;
    }
    if (result.fields && Object.keys(result.fields).length > 0) setErrors(result.fields);
    else toast.error('Could not save your out of office', { description: result.error });
  }

  async function end() {
    setEnding(true);
    const result = await endOwnCoverAction(params);
    setEnding(false);
    setConfirmEnd(false);
    if (result.ok) {
      toast.success(COVER_COPY.ended);
      setEndsOn('');
      setCoverUserId('');
      setStartsOn(initial.today);
      router.refresh();
    } else {
      toast.error('Could not end the cover', { description: result.error });
    }
  }

  return (
    <div className="max-w-[760px] space-y-6">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>
              <h2>{COVER_COPY.heading}</h2>
            </CardTitle>
            <CardDescription>
              {COVER_COPY.description} Days follow the organisation’s time zone (
              {initial.timeZone.replaceAll('_', ' ')}).
            </CardDescription>
          </div>
          {cover ? <CoverStateBadge state={cover.state} /> : null}
        </CardHeader>
        <form onSubmit={(event) => void save(event)} noValidate aria-label={COVER_COPY.heading}>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div className="grid content-start gap-1.5">
              <Label htmlFor={field('startsOn')}>First day away</Label>
              <Input
                id={field('startsOn')}
                type="date"
                value={startsOn}
                disabled={saving}
                onChange={(e) => {
                  setStartsOn(e.target.value);
                  setErrors({});
                }}
                aria-invalid={errors.startsOn ? true : undefined}
                aria-describedby={errors.startsOn ? `${field('startsOn')}-error` : undefined}
              />
              <FieldError id={`${field('startsOn')}-error`} message={errors.startsOn} />
            </div>
            <div className="grid content-start gap-1.5">
              <Label htmlFor={field('endsOn')}>Last day away</Label>
              <Input
                id={field('endsOn')}
                type="date"
                value={endsOn}
                min={startsOn || initial.today}
                disabled={saving}
                onChange={(e) => {
                  setEndsOn(e.target.value);
                  setErrors({});
                }}
                aria-invalid={errors.endsOn ? true : undefined}
                aria-describedby={errors.endsOn ? `${field('endsOn')}-error` : undefined}
              />
              <FieldError id={`${field('endsOn')}-error`} message={errors.endsOn} />
            </div>
            <div className="grid content-start gap-1.5 sm:col-span-2">
              <Label htmlFor={field('coverUserId')}>Cover</Label>
              <Select
                value={coverUserId}
                disabled={saving || initial.options.length === 0}
                onValueChange={(value) => {
                  setCoverUserId(value);
                  setErrors({});
                }}
              >
                <SelectTrigger
                  id={field('coverUserId')}
                  className="w-full"
                  aria-invalid={errors.coverUserId ? true : undefined}
                  aria-describedby={`${field('coverUserId')}-hint${errors.coverUserId ? ` ${field('coverUserId')}-error` : ''}`}
                >
                  <SelectValue placeholder="Choose a member" />
                </SelectTrigger>
                <SelectContent>
                  {initial.options.map((option) => (
                    <SelectItem key={option.userId} value={option.userId}>
                      {option.name} · {ROLE_LABELS[option.role] ?? option.role}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id={`${field('coverUserId')}-hint`} className="text-muted-foreground text-xs">
                {initial.options.length === 0
                  ? 'No other owner, admin or approver can cover for you yet.'
                  : 'They get your approval alerts and may decide what you could decide.'}
              </p>
              <FieldError id={`${field('coverUserId')}-error`} message={errors.coverUserId} />
            </div>
          </CardContent>
          <CardFooter>
            {cover ? (
              <Button
                type="button"
                variant="outline"
                className="mr-auto"
                onClick={() => setConfirmEnd(true)}
                disabled={saving || ending}
              >
                End cover
              </Button>
            ) : null}
            <Button type="submit" disabled={saving || initial.options.length === 0}>
              {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {cover ? 'Save changes' : 'Set out of office'}
            </Button>
          </CardFooter>
        </form>
      </Card>

      {initial.covering.length > 0 ? (
        <Card>
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>
                <h2>You are covering</h2>
              </CardTitle>
              <CardDescription>
                While they are away you get their approval alerts and may decide their approvals.
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <ul className="divide-y rounded-lg border" aria-label="Members you cover for">
              {initial.covering.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
                  <span className="min-w-0 flex-1 text-[13.5px]">
                    <span className="font-medium">{row.userName}</span>{' '}
                    <span className="text-muted-foreground">
                      {formatDay(row.startsOn)} to {formatDay(row.endsOn)}
                    </span>
                  </span>
                  <CoverStateBadge state={row.state} />
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      <Dialog open={confirmEnd} onOpenChange={setConfirmEnd}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>End your cover?</DialogTitle>
            <DialogDescription>
              {cover
                ? `${cover.coverName} stops getting your approval alerts and can no longer decide approvals for you.`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmEnd(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void end()} disabled={ending}>
              {ending ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              End cover
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
