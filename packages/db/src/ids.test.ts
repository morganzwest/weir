import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ID_PREFIXES,
  type IdOf,
  InvalidIdError,
  idFromUuid,
  idToUuid,
  isId,
  newId,
  type OrgId,
  parseId,
  type RunId,
  typeIdPattern,
} from './ids';

// Vectors from the TypeID specification (spec/valid.yml), re-prefixed with a Weir prefix.
const SPEC_VECTORS = [
  ['00000000-0000-0000-0000-000000000000', '00000000000000000000000000'],
  ['00000000-0000-0000-0000-000000000001', '00000000000000000000000001'],
  ['00000000-0000-0000-0000-00000000000a', '0000000000000000000000000a'],
  ['00000000-0000-0000-0000-000000000010', '0000000000000000000000000g'],
  ['00000000-0000-0000-0000-000000000020', '00000000000000000000000010'],
  ['ffffffff-ffff-ffff-ffff-ffffffffffff', '7zzzzzzzzzzzzzzzzzzzzzzzzz'],
  ['0110c853-1d09-52d8-d73e-1194e95b5f19', '0123456789abcdefghjkmnpqrs'],
  ['01890a5d-ac96-774b-bcce-b302099a8057', '01h455vb4pex5vsknk084sn02q'],
] as const;

describe('TypeID helpers (SPEC §6.1)', () => {
  it('covers exactly the prefixes listed in SPEC §6.1 plus the D-82, D-77 and D-106 addenda', () => {
    expect(Object.keys(ID_PREFIXES).sort()).toEqual(
      [
        'org',
        'ws',
        'usr',
        'evt',
        'cor',
        'run',
        'stp',
        'apr',
        'ag',
        'ctr',
        'flw',
        'ks',
        'chk',
        'key',
        'whk',
        'ntf',
        'turn',
        'mem',
        'inv',
        'pol',
        'conn',
        'msg',
        // D-116: provider credentials and organisation data keys.
        'pcr',
        'dek',
        // D-118: the global model price list.
        'prm',
        // D-121: knowledge documents.
        'kdoc',
        // D-165: webhook deliveries.
        'whd',
        // T7.10: MCP connections.
        'mcp',
        // T7.4: SCIM tokens and groups.
        'sct',
        'grp',
        // D-218, D-219: HubSpot connections and Teams notification targets.
        'hsc',
        'ntt',
        // D-351: Aircall connections.
        'acn',
        // D-263: MCP OAuth clients, grants and tokens.
        'ocl',
        'ogr',
        'otk',
        // D-287: agent test cases and test runs.
        'atc',
        'atr',
        // D-280, D-281, D-282: covers, alert preferences and push subscriptions.
        'cov',
        'alp',
        'psh',
        // D-284: spend alert rules.
        'spa',
        // D-230, D-232: shared voices and How this sounds previews.
        'voice',
        'prv',
        // D-276: hand-offs.
        'hof',
        // D-320: shadow runs.
        'shr',
        // D-323: shadow batches.
        'shb',
        // D-350: Stripe connections.
        'stc',
      ].sort(),
    );
  });

  it.each(SPEC_VECTORS)('encodes and decodes %s as the spec does', (uuid, suffix) => {
    const id = idFromUuid('org', uuid);
    expect(id).toBe(`org_${suffix}`);
    expect(idToUuid('org', id)).toBe(uuid);
    expect(parseId('org', `org_${suffix}`)).toBe(id);
  });

  it('creates IDs with the prefix, a 26-character suffix and a UUIDv7 inside', () => {
    for (const prefix of Object.keys(ID_PREFIXES) as (keyof typeof ID_PREFIXES)[]) {
      const id = newId(prefix);
      expect(id).toMatch(new RegExp(typeIdPattern(prefix)));
      const uuid = idToUuid(prefix, id);
      expect(uuid.charAt(14)).toBe('7'); // version
      expect('89ab').toContain(uuid.charAt(19)); // RFC 9562 variant
    }
  });

  it('embeds the creation time in milliseconds', () => {
    const before = Date.now();
    const id = newId('evt');
    const after = Date.now();
    const ms = Number.parseInt(idToUuid('evt', id).replaceAll('-', '').slice(0, 12), 16);
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThanOrEqual(after + 1);
  });

  it('sorts in creation order, including many IDs in the same millisecond', () => {
    const ids = Array.from({ length: 5_000 }, () => newId('run'));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('rejects values that are not a TypeID with the expected prefix', () => {
    const valid = newId('org');
    const suffix = valid.slice(4);
    const invalid: unknown[] = [
      undefined,
      null,
      42,
      '',
      'org_',
      suffix,
      `ws_${suffix}`,
      `ORG_${suffix}`,
      `org_${suffix.toUpperCase()}`,
      `org_${suffix}0`,
      `org_${suffix.slice(1)}`,
      `org_8${suffix.slice(1)}`, // overflows 128 bits
      `org_${suffix.slice(0, -1)}u`, // u is not in the alphabet
      `org_${suffix.slice(0, -1)},`,
      `org__${suffix}`,
      ` org_${suffix}`,
    ];
    for (const value of invalid) {
      expect(isId('org', value)).toBe(false);
      expect(() => parseId('org', value)).toThrow(InvalidIdError);
      if (typeof value === 'string') {
        expect(new RegExp(typeIdPattern('org')).test(value)).toBe(false);
      }
    }
    expect(isId('org', valid)).toBe(true);
  });

  it('does not echo rejected input in the error message', () => {
    const error = (() => {
      try {
        parseId('usr', 'jane@example.com');
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(InvalidIdError);
    expect((error as InvalidIdError).message).not.toContain('jane');
    expect((error as InvalidIdError).code).toBe('invalid_id');
    expect(() => idFromUuid('org', 'not-a-uuid')).toThrow(InvalidIdError);
  });

  it('brands IDs so different kinds cannot be mixed up', () => {
    expectTypeOf(newId('org')).toEqualTypeOf<OrgId>();
    expectTypeOf(parseId('run', newId('run'))).toEqualTypeOf<RunId>();
    expectTypeOf<IdOf<'run'>>().toEqualTypeOf<RunId>();
    expectTypeOf<OrgId>().not.toEqualTypeOf<RunId>();
    // @ts-expect-error a plain string is not an OrgId
    const plain: OrgId = 'org_00000000000000000000000000';
    // @ts-expect-error a RunId is not an OrgId
    const crossed: OrgId = newId('run');
    expect([plain, crossed]).toHaveLength(2);
  });
});
