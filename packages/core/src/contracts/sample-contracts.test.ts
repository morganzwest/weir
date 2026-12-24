import { contractSchemaHash, validateContractData } from '@weir/gateway';
import {
  contractFieldsSchema,
  contractJsonSchema,
  createContractSchema,
  publishContractVersionSchema,
} from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { SAMPLE_CONTRACTS } from './sample-contracts';

function liveSchema(key: string) {
  const sample = SAMPLE_CONTRACTS.find((c) => c.key === key);
  const live = sample?.versions.at(-1);
  if (!sample || !live) throw new Error(`no sample ${key}`);
  const schema = contractJsonSchema(sample.name, contractFieldsSchema.parse(live.fields));
  return (data: unknown) => validateContractData(contractSchemaHash(schema), schema, data);
}

describe('the prototype contracts (agents-pages §7)', () => {
  it('are valid service inputs for every version', () => {
    for (const sample of SAMPLE_CONTRACTS) {
      const [first, ...later] = sample.versions;
      expect(
        createContractSchema.safeParse({
          name: sample.name,
          title: first?.title,
          description: first?.description,
          risk: sample.risk,
          approvalPolicy: sample.approvalPolicy,
          fields: first?.fields,
        }).success,
        sample.key,
      ).toBe(true);
      later.forEach((version, index) => {
        expect(
          publishContractVersionSchema.safeParse({ expectedVersion: index + 1, ...version })
            .success,
          `${sample.key} v${index + 2}`,
        ).toBe(true);
      });
    }
  });

  it('match the prototype table: names, versions, risk and workspace', () => {
    expect(
      SAMPLE_CONTRACTS.map((c) => [c.key, c.workspace, c.name, c.versions.length, c.risk]),
    ).toEqual([
      ['checkin', 'arvel', 'guest.checkin.early_request', 3, 'medium'],
      ['issue', 'arvel', 'guest.issue.report', 2, 'low'],
      ['refund', 'arvel', 'billing.refund.request', 1, 'high'],
      ['amend', 'arvel', 'booking.amend', 1, 'high'],
      ['dkIssue', 'ndk', 'guest.issue.report', 1, 'low'],
      ['quote', 'ngn', 'ngn.quote.request', 1, 'medium'],
    ]);
  });

  it('early check-in v3 runs the schema-failure journey (D-20, sim#7)', () => {
    const check = liveSchema('checkin');
    const call = {
      reservationId: 'AA-24811',
      guestName: 'Zoë Ünal',
      requestedTime: '11:00',
      conversationId: 'conv_1',
    };
    expect(check(call)).toEqual({ ok: true });
    expect(check({ ...call, requestedTime: 'about 11' })).toEqual({
      ok: false,
      issues: [{ path: 'requestedTime', message: 'requestedTime must be HH:MM' }],
    });
  });

  it('fault reports accept only the listed categories', () => {
    const check = liveSchema('issue');
    const call = {
      reservationId: 'AA-24811',
      unit: 'Shoreditch 4B',
      category: 'heating',
      description: 'No hot water',
      conversationId: 'conv_1',
    };
    expect(check(call)).toEqual({ ok: true });
    expect(check({ ...call, category: 'noise' })).toMatchObject({ ok: false });
  });
});
