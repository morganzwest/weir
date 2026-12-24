import { describe, expect, it } from 'vitest';
import { flowDraftSchema } from './flow';
import {
  blankFlowDraft,
  createFlowSchema,
  deleteFlowSchema,
  FLOW_STORAGE_COPY,
  flowNameSchema,
  listFlowsSchema,
  publishFlowSchema,
  saveFlowDraftSchema,
  triggerStepName,
} from './flow-storage';

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((issue) => issue.message) ?? [];

describe('flow names and notes', () => {
  it('trims names and needs 3 to 100 characters', () => {
    expect(flowNameSchema.parse('  Late check-out request ')).toBe('Late check-out request');
    expect(messages(flowNameSchema.safeParse('  ab '))).toEqual([FLOW_STORAGE_COPY.nameShort]);
    expect(messages(flowNameSchema.safeParse('x'.repeat(101)))).toEqual([
      FLOW_STORAGE_COPY.nameLong,
    ]);
  });

  it('takes an optional change note of up to 500 characters to publish (D-352)', () => {
    expect(publishFlowSchema.parse({ expectedRevision: 2, note: ' Added SLA ' })).toEqual({
      expectedRevision: 2,
      note: 'Added SLA',
    });
    expect(publishFlowSchema.parse({ expectedRevision: 2 })).toEqual({
      expectedRevision: 2,
      note: '',
    });
    expect(publishFlowSchema.parse({ expectedRevision: 2, note: '   ' })).toEqual({
      expectedRevision: 2,
      note: '',
    });
    expect(
      messages(publishFlowSchema.safeParse({ expectedRevision: 2, note: 'x'.repeat(501) })),
    ).toEqual([FLOW_STORAGE_COPY.noteLong]);
    expect(publishFlowSchema.safeParse({ expectedRevision: 0, note: 'Fine' }).success).toBe(false);
  });
});

describe('blankFlowDraft', () => {
  it('builds a draft with only the trigger step and default settings', () => {
    const draft = blankFlowDraft({ kind: 'event', name: 'guest.checkout.late_request' });
    expect(flowDraftSchema.parse(draft)).toEqual(draft);
    expect(draft.nodes).toEqual([
      {
        id: 'n1',
        type: 'trigger',
        name: 'Event: guest.checkout.late_request',
        x: 400,
        y: 40,
        cfg: { kind: 'event', name: 'guest.checkout.late_request' },
      },
    ]);
    expect(draft.edges).toEqual([]);
    expect(draft.settings).toEqual({
      retries: 3,
      timeoutMinutes: 30,
      concurrency: 20,
      idempotency: '',
    });
  });

  it('names schedule triggers by their cron and copies contract and cron fields', () => {
    expect(
      triggerStepName({ kind: 'schedule', name: 'schedule.daily_digest', cron: '0 7 * * *' }),
    ).toBe('Schedule: 0 7 * * *');
    const draft = blankFlowDraft({
      kind: 'contract',
      name: 'guest.issue.report',
      contractId: 'ctr_01h455vb4pex5vsknk084sn02q',
    });
    expect(draft.nodes[0]?.cfg).toEqual({
      kind: 'contract',
      name: 'guest.issue.report',
      contractId: 'ctr_01h455vb4pex5vsknk084sn02q',
    });
  });
});

describe('service inputs', () => {
  const draft = blankFlowDraft({ kind: 'event', name: 'guest.checkout.late_request' });

  it('accepts a new flow with a draft and rejects unknown fields', () => {
    expect(createFlowSchema.parse({ name: 'Late check-out', draft })).toMatchObject({
      name: 'Late check-out',
    });
    expect(
      createFlowSchema.safeParse({ name: 'Late check-out', draft, status: 'active' }).success,
    ).toBe(false);
  });

  it('rejects a draft save that breaks the draft structure', () => {
    const broken = { ...draft, edges: [{ id: 'e1', from: 'n1', to: 'n9', port: 'out' }] };
    const result = saveFlowDraftSchema.safeParse({ expectedRevision: 1, draft: broken });
    expect(result.success).toBe(false);
  });

  it('defaults the list filter and limits the confirmation text', () => {
    expect(listFlowsSchema.parse({})).toEqual({ status: 'all', search: '' });
    expect(deleteFlowSchema.safeParse({ confirmName: 'x'.repeat(151) }).success).toBe(false);
  });
});
