import { validateFlow } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  emptyNewFlowForm,
  NEW_FLOW_TEMPLATES,
  type NewFlowForm,
  newFlowDraft,
  newFlowErrors,
  previewSteps,
  previewSummary,
  scheduleEventName,
  suggestFlowName,
  withSuggestedName,
} from './new-flow';
import { formatRunTime, nextRuns, scheduleCron, scheduleError } from './schedule';

const AGENT = 'ag_01jfz0w6d8e9f0g1h2j3k4m5n6';
const CONTRACT = {
  id: 'ctr_01jfz0w6d8e9f0g1h2j3k4m5n6',
  name: 'guest.checkin.early_request',
  title: 'Early check-in request',
  description: 'A guest asks to check in early',
  version: 2,
  risk: 'medium' as const,
  flowId: null,
};
const WEBHOOK = {
  id: 'whk_01jfz0w6d8e9f0g1h2j3k4m5n6',
  name: 'Booking engine',
  eventName: 'booking.created',
  receivedToday: 4,
};

const forms = {
  contract: { ...emptyNewFlowForm(true), name: 'Early check-in', contract: CONTRACT },
  event: {
    ...emptyNewFlowForm(false),
    name: 'Late check-out',
    eventName: 'guest.checkout.late_request',
  },
  webhook: { ...emptyNewFlowForm(false), kind: 'webhook', name: 'Bookings', webhook: WEBHOOK },
  schedule: { ...emptyNewFlowForm(false), kind: 'schedule', name: 'Daily digest' },
} satisfies Record<string, NewFlowForm>;

describe('new flow templates (FR-60, D-154)', () => {
  for (const [kind, form] of Object.entries(forms)) {
    for (const template of NEW_FLOW_TEMPLATES) {
      it(`${template} on a ${kind} trigger is a valid definition`, () => {
        expect(newFlowErrors({ ...form, template })).toEqual({});
        const draft = newFlowDraft({ ...form, template }, AGENT);
        const { errors } = validateFlow(draft);
        // Blank is the trigger alone, so its only error is the one the canvas asks you to fix.
        expect(errors.map((e) => e.code)).toEqual(
          template === 'blank' ? ['trigger_unconnected'] : [],
        );
      });
    }
  }

  it('connects the steps in a vertical line through the right ports', () => {
    const agent = newFlowDraft({ ...forms.event, template: 'agent' }, AGENT);
    expect(agent.nodes.map((n) => n.type)).toEqual([
      'trigger',
      'agent',
      'condition',
      'http',
      'emit',
    ]);
    expect(agent.edges.map((e) => e.port)).toEqual(['out', 'out', 'true', 'out']);
    expect(agent.nodes.map((n) => n.x)).toEqual([400, 400, 400, 400, 400]);
    expect(agent.nodes.map((n) => n.y)).toEqual([40, 180, 320, 460, 600]);
    expect(agent.nodes[2]?.cfg).toMatchObject({ stepNodeId: 'n2', value: 'proceed' });
    expect(agent.nodes[4]?.cfg).toEqual({ event: 'guest.checkout.handled' });

    const human = newFlowDraft({ ...forms.contract, template: 'human' }, AGENT);
    expect(human.nodes.map((n) => n.type)).toEqual([
      'trigger',
      'agent',
      'approval',
      'http',
      'message',
    ]);
    expect(human.edges.map((e) => e.port)).toEqual(['out', 'out', 'approved', 'out']);

    const request = newFlowDraft({ ...forms.webhook, template: 'request' }, null);
    expect(request.nodes.map((n) => n.type)).toEqual(['trigger', 'http', 'wait', 'message']);
    expect(request.nodes[2]?.cfg).toEqual({
      event: 'booking.replied',
      match: 'correlationId',
      timeout: '30m',
    });

    const notify = newFlowDraft({ ...forms.event, template: 'notify' }, null);
    expect(notify.nodes.map((n) => n.type)).toEqual(['trigger', 'message']);
  });

  it('builds the trigger from the form', () => {
    expect(newFlowDraft(forms.contract, null).trigger).toEqual({
      kind: 'contract',
      name: 'guest.checkin.early_request',
      contractId: CONTRACT.id,
    });
    expect(newFlowDraft(forms.webhook, null).trigger).toEqual({
      kind: 'webhook',
      name: 'booking.created',
    });
    expect(scheduleEventName('Morning digest!')).toBe('schedule.morning_digest');
    expect(newFlowDraft(forms.schedule, null).trigger).toEqual({
      kind: 'schedule',
      name: 'schedule.daily_digest',
      cron: '0 7 * * *',
    });
  });

  it('validates the fields', () => {
    expect(newFlowErrors({ ...forms.event, name: 'ab', eventName: 'Bad' })).toEqual({
      name: 'Give the flow a name of at least 3 characters.',
      eventName: 'Event names are lower case and dot separated, e.g. guest.checkout.late_request',
    });
    expect(newFlowErrors({ ...forms.contract, contract: null })).toEqual({
      contract: 'Choose a contract.',
    });
    expect(newFlowErrors({ ...forms.webhook, webhook: null })).toEqual({
      webhook: 'Choose a webhook endpoint.',
    });
    const custom = { preset: 'custom' as const, time: '07:00', cron: '0 7 *' };
    expect(newFlowErrors({ ...forms.schedule, schedule: custom })).toEqual({
      cron: 'The cron expression needs 5 fields.',
    });
  });
});

describe('suggested name', () => {
  it('follows the trigger until the person edits it', () => {
    expect(suggestFlowName(forms.contract)).toBe('Early check-in request');
    expect(suggestFlowName({ ...forms.contract, contract: { ...CONTRACT, title: '' } })).toBe(
      'Guest checkin early request',
    );
    expect(suggestFlowName(forms.event)).toBe('Guest checkout late request');
    expect(suggestFlowName({ ...forms.event, eventName: 'guest.' })).toBe('');
    expect(suggestFlowName(forms.webhook)).toBe('Booking created');
    expect(suggestFlowName(forms.schedule)).toBe('Daily digest');
    const weekly = { ...forms.schedule.schedule, preset: 'weekly' as const };
    expect(suggestFlowName({ ...forms.schedule, schedule: weekly })).toBe('Weekly digest');

    expect(withSuggestedName({ ...forms.event, name: '' }).name).toBe(
      'Guest checkout late request',
    );
    expect(withSuggestedName({ ...forms.event, name: 'Mine', nameEdited: true }).name).toBe('Mine');
  });
});

describe('preview', () => {
  it('lists the steps and says when it runs', () => {
    expect(previewSteps({ ...forms.webhook, template: 'request' })).toEqual([
      { type: 'trigger', label: 'Booking engine · booking.created' },
      { type: 'http', label: 'HTTP request' },
      { type: 'wait', label: 'Await event' },
      { type: 'message', label: 'Send message' },
    ]);
    expect(previewSummary(forms.contract, 'Europe/London')).toBe(
      'Runs when an agent or the API calls guest.checkin.early_request.',
    );
    expect(previewSummary(forms.event, 'Europe/London')).toBe(
      'Runs each time guest.checkout.late_request is accepted by the gateway.',
    );
    expect(previewSummary(forms.webhook, 'Europe/London')).toBe(
      'Runs when Booking engine posts a signed booking.created event.',
    );
    expect(previewSummary(forms.schedule, 'Europe/London')).toBe(
      'Runs every day at 07:00 Europe/London.',
    );
  });
});

describe('schedule presets and next runs (D-154)', () => {
  it('writes the cron for each preset', () => {
    const at = (preset: 'hourly' | 'daily' | 'weekdays' | 'weekly') =>
      scheduleCron({ preset, time: '18:05', cron: '' });
    expect(at('hourly')).toBe('0 * * * *');
    expect(at('daily')).toBe('5 18 * * *');
    expect(at('weekdays')).toBe('5 18 * * 1-5');
    expect(at('weekly')).toBe('5 18 * * 1');
    expect(scheduleCron({ preset: 'custom', time: '', cron: ' */15  9-17 * * 1-5 ' })).toBe(
      '*/15 9-17 * * 1-5',
    );
    expect(scheduleError({ preset: 'daily', time: '25:00', cron: '' })).toBe(
      'Enter a time, e.g. 07:00.',
    );
    expect(scheduleError({ preset: 'custom', time: '', cron: '61 * * * *' })).toBe(
      'The minute must be 0 to 59.',
    );
  });

  it('computes the next runs in the workspace time zone across the spring DST change', () => {
    // Europe/London moves from GMT to BST at 01:00 UTC on Sunday 28 March 2027.
    const runs = nextRuns('0 7 * * *', 'Europe/London', new Date('2027-03-26T12:00:00Z'));
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2027-03-27T07:00:00.000Z',
      '2027-03-28T06:00:00.000Z',
      '2027-03-29T06:00:00.000Z',
    ]);
    expect(runs.map((d) => formatRunTime(d, 'Europe/London'))).toEqual([
      'Sat 27 Mar, 07:00',
      'Sun 28 Mar, 07:00',
      'Mon 29 Mar, 07:00',
    ]);
  });

  it('computes weekday runs in a zone far from UTC', () => {
    const runs = nextRuns('30 9 * * 1-5', 'America/New_York', new Date('2026-12-04T20:00:00Z'));
    // Friday 4 December 15:00 in New York: the next runs are Monday to Wednesday.
    expect(runs.map((d) => formatRunTime(d, 'America/New_York'))).toEqual([
      'Mon 7 Dec, 09:30',
      'Tue 8 Dec, 09:30',
      'Wed 9 Dec, 09:30',
    ]);
    expect(runs[0]?.toISOString()).toBe('2026-12-07T14:30:00.000Z');
  });

  it('returns nothing for an expression outside the D-98 grammar', () => {
    expect(nextRuns('0 7 * * MON', 'Europe/London', new Date())).toEqual([]);
    expect(nextRuns('0 7 *', 'Europe/London', new Date())).toEqual([]);
  });
});
