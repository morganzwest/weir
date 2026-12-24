'use client';

// Settings > General (T7.9, FR-120, prototype gov-pages §4.1, D-01, D-159): organisation name and
// time zone; URL, data region and currency read-only. "Save" writes `org.updated`. Members without
// `org:update` see the values read-only. SSO (T7.3) and the two-factor policy (T7.2) add their own
// cards below this one.

import type { OrgGeneral } from '@weir/core';
import { ORG_TIME_ZONES } from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { saveOrgGeneralAction } from '../../../../../actions/settings';
import { syncGeneralForm } from '../../../../../lib/settings/general-sync';
import { FieldError } from '../../contracts/_components/field-error';

const CURRENCY_LABELS: Record<string, string> = { GBP: 'Pound sterling (GBP)' };

export interface GeneralTabProps {
  params: { org: string; ws: string };
  initial: OrgGeneral;
  canEdit: boolean;
  /** From WEIR_DATA_REGION; the field is left out when the install does not set it. */
  dataRegion: string | undefined;
}

export function GeneralTab({ params, initial, canEdit, dataRegion }: GeneralTabProps) {
  const router = useRouter();
  const base = useId();
  const id = (key: string) => `${base}-${key}`;
  const [general, setGeneral] = useState(initial);
  const [name, setName] = useState(initial.name);
  const [timeZone, setTimeZone] = useState(initial.timeZone);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  // Other cards on this page update the organisations row and refresh the page (D-168): adopt
  // the new version during render, keeping unsaved edits unless the name or time zone moved.
  const [seen, setSeen] = useState(initial.updatedAt);
  if (initial.updatedAt !== seen) {
    setSeen(initial.updatedAt);
    const next = syncGeneralForm({ general, name, timeZone }, initial);
    if (next.general !== general) setGeneral(next.general);
    if (next.name !== name) setName(next.name);
    if (next.timeZone !== timeZone) setTimeZone(next.timeZone);
  }
  const zones: readonly string[] = ORG_TIME_ZONES.includes(
    general.timeZone as (typeof ORG_TIME_ZONES)[number],
  )
    ? ORG_TIME_ZONES
    : [general.timeZone, ...ORG_TIME_ZONES];

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (name.trim().length < 2) {
      setErrors({ name: 'Organisation name is required' });
      toast.error('Organisation name is required');
      return;
    }
    setSaving(true);
    const result = await saveOrgGeneralAction(params, {
      name,
      timeZone,
      expectedUpdatedAt: general.updatedAt,
    });
    setSaving(false);
    if (!result.ok) {
      setErrors(result.fieldErrors ?? {});
      toast.error(result.error);
      return;
    }
    setErrors({});
    setGeneral(result.value.general);
    setName(result.value.general.name);
    setTimeZone(result.value.general.timeZone);
    if (result.value.changed.length === 0) {
      toast('No changes to save');
      return;
    }
    toast.success('Organisation saved');
    router.refresh();
  }

  return (
    <Card className="max-w-[760px]">
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2>Organisation</h2>
          </CardTitle>
          <CardDescription>Tenant-wide settings for {general.name}</CardDescription>
        </div>
      </CardHeader>
      <form onSubmit={onSubmit} noValidate aria-label="Organisation">
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('name')}>Name</Label>
            <Input
              id={id('name')}
              value={name}
              maxLength={80}
              readOnly={!canEdit}
              disabled={saving}
              onChange={(e) => {
                setName(e.target.value);
                setErrors({});
              }}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? `${id('name')}-error` : undefined}
            />
            <FieldError id={`${id('name')}-error`} message={errors.name} />
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('url')}>URL</Label>
            <Input
              id={id('url')}
              value={`app.weir.morganwest.me/${general.slug}`}
              readOnly
              className="font-mono"
              aria-describedby={`${id('url')}-hint`}
            />
            <p id={`${id('url')}-hint`} className="text-muted-foreground text-xs">
              Set when the organisation was created. It cannot be changed.
            </p>
          </div>
          {dataRegion ? (
            <div className="grid content-start gap-1.5">
              <Label htmlFor={id('region')}>Data region</Label>
              <Input
                id={id('region')}
                value={dataRegion}
                readOnly
                aria-describedby={`${id('region')}-hint`}
              />
              <p id={`${id('region')}-hint`} className="text-muted-foreground text-xs">
                Set by whoever runs this server. Model providers you connect may process prompts
                elsewhere.
              </p>
            </div>
          ) : null}
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('timeZone')}>Time zone</Label>
            <Select
              value={timeZone}
              disabled={saving || !canEdit}
              onValueChange={(value) => setTimeZone(value)}
            >
              <SelectTrigger
                id={id('timeZone')}
                className="w-full"
                aria-describedby={`${id('timeZone')}-hint`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {zones.map((zone) => (
                  <SelectItem key={zone} value={zone}>
                    {zone.replaceAll('_', ' ')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={`${id('timeZone')}-hint`} className="text-muted-foreground text-xs">
              Times, agent budgets and usage months follow this zone.
            </p>
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor={id('currency')}>Currency</Label>
            <Input
              id={id('currency')}
              value={CURRENCY_LABELS[general.currency] ?? general.currency}
              readOnly
              aria-describedby={`${id('currency')}-hint`}
            />
            <p id={`${id('currency')}-hint`} className="text-muted-foreground text-xs">
              Agent budgets and model costs use this currency.
            </p>
          </div>
        </CardContent>
        {canEdit ? (
          <CardFooter>
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Save
            </Button>
          </CardFooter>
        ) : (
          <CardFooter className="justify-start">
            <p className="text-muted-foreground text-sm">
              Only owners and admins can change organisation settings.
            </p>
          </CardFooter>
        )}
      </form>
    </Card>
  );
}
