// Schedule triggers in the New flow dialog (T5.5, FR-60, D-154): presets that write the cron, the
// wording the preview uses, and the next run times in the organisation's time zone. The cron
// grammar is D-98's (`parseCron`); next runs come from cron-parser, the library pg-boss schedules
// with, so the dialog and the scheduler agree on daylight saving changes.

import { parseCron } from '@weir/schemas';
import { CronExpressionParser } from 'cron-parser';

export const SCHEDULE_PRESETS = ['hourly', 'daily', 'weekdays', 'weekly', 'custom'] as const;
export type SchedulePreset = (typeof SCHEDULE_PRESETS)[number];

export const SCHEDULE_PRESET_LABELS: Readonly<Record<SchedulePreset, string>> = {
  hourly: 'Every hour',
  daily: 'Every day',
  weekdays: 'Weekdays',
  weekly: 'Weekly on Monday',
  custom: 'Custom cron',
};

export interface ScheduleForm {
  preset: SchedulePreset;
  /** `HH:MM`, 24-hour, for the daily, weekday and weekly presets. */
  time: string;
  /** The expression typed for the custom preset. */
  cron: string;
}

export const DEFAULT_SCHEDULE: ScheduleForm = { preset: 'daily', time: '07:00', cron: '0 7 * * *' };

/** Presets that need a time of day. */
export const presetHasTime = (preset: SchedulePreset) => preset !== 'hourly' && preset !== 'custom';

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function hourMinute(time: string): [number, number] {
  const m = TIME.exec(time.trim());
  return m ? [Number(m[1]), Number(m[2])] : [7, 0];
}

/** The cron expression the form describes. */
export function scheduleCron(form: ScheduleForm): string {
  const [h, m] = hourMinute(form.time);
  switch (form.preset) {
    case 'hourly':
      return '0 * * * *';
    case 'daily':
      return `${m} ${h} * * *`;
    case 'weekdays':
      return `${m} ${h} * * 1-5`;
    case 'weekly':
      return `${m} ${h} * * 1`;
    case 'custom':
      return form.cron.trim().replace(/\s+/g, ' ');
  }
}

/** The error to show for the form, or null. */
export function scheduleError(form: ScheduleForm): string | null {
  if (presetHasTime(form.preset) && !TIME.test(form.time.trim()))
    return 'Enter a time, e.g. 07:00.';
  const parsed = parseCron(scheduleCron(form));
  return parsed.ok ? null : parsed.detail;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "every day at 07:00", "every hour", … for the preview sentence. */
export function scheduleWording(form: ScheduleForm): string {
  const [h, m] = hourMinute(form.time);
  const at = `${pad(h)}:${pad(m)}`;
  switch (form.preset) {
    case 'hourly':
      return 'every hour, on the hour';
    case 'daily':
      return `every day at ${at}`;
    case 'weekdays':
      return `every weekday at ${at}`;
    case 'weekly':
      return `every Monday at ${at}`;
    case 'custom':
      return `on the schedule ${scheduleCron(form)}`;
  }
}

/**
 * The next `count` run times after `from`, as UTC instants, in `timeZone`. Empty when the
 * expression is not valid (D-98 grammar) or the zone is unknown.
 */
export function nextRuns(cron: string, timeZone: string, from: Date, count = 3): Date[] {
  if (!parseCron(cron).ok) return [];
  try {
    const expression = CronExpressionParser.parse(cron, { currentDate: from, tz: timeZone });
    return expression.take(count).map((date) => date.toDate());
  } catch {
    return [];
  }
}

/** "Mon 7 Dec, 07:00" in `timeZone`. */
export function formatRunTime(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${get('weekday')} ${get('day')} ${get('month')}, ${get('hour')}:${get('minute')}`;
}
