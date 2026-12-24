import { describe, expect, it } from 'vitest';
import type { TemplateContext } from './flow-path';
import {
  parseTemplate,
  renderTemplate,
  renderTemplateRecord,
  renderTemplateText,
  TEMPLATE_LIMITS,
  TemplateValueError,
  templatePaths,
  templateSchema,
} from './flow-template';

const context: TemplateContext = {
  event: {
    id: 'evt_01',
    name: 'guest.checkin.early_request',
    correlationId: 'cor_01',
    data: {
      reservationId: 'AA-24811',
      requestedTime: '10:30',
      nights: 3,
      vip: false,
      note: 'Say "hi" & bye',
      address: { city: 'London' },
      tags: ['quiet', 'late'],
      none: null,
    },
  },
  steps: {
    'Look up reservation': { unit: 'Shoreditch 4.12', found: true },
    'Compose reply': { text: 'Hello there' },
  },
  run: { id: 'run_01', correlationId: 'cor_01', hop: 2 },
};

describe('parseTemplate', () => {
  it('splits text and placeholders', () => {
    const parsed = parseTemplate('Hi {{ event.data.reservationId }}!');
    expect(parsed.ok && parsed.template.parts).toEqual([
      { kind: 'text', text: 'Hi ' },
      { kind: 'path', path: { root: 'event', segments: ['data', 'reservationId'] } },
      { kind: 'text', text: '!' },
    ]);
  });

  it('accepts placeholders without spaces and plain text', () => {
    expect(parseTemplate('{{event.data.x}}').ok).toBe(true);
    expect(parseTemplate('no placeholders }} here').ok).toBe(true);
    expect(parseTemplate('').ok).toBe(true);
  });

  it.each([
    ['Hi {{ event.data.x', '"{{" at character 4 is not closed'],
    ['{{ }}', 'empty {{ }}'],
    ['{{ event.data.x + 1 }}', 'must hold a single path'],
    ['{{ severity }}', 'paths start with event, steps or run, not "severity"'],
    ['{{ event.date }}', 'event has no field date'],
    ['{{ steps }}', 'name a step'],
    ['{{ event.constructor }}', 'not allowed'],
    ['{{ eval("x") }}', 'must hold a single path'],
    ['{{ event.data["x }}', 'unclosed string'],
  ])('refuses %s', (src, detail) => {
    const parsed = parseTemplate(src);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain(detail);
  });

  it('reads a step name containing braces and placeholders across lines', () => {
    const parsed = parseTemplate('{{ steps["Odd }} name"].x }} and {{\n  run.id\n}}');
    expect(parsed.ok && parsed.template.parts).toEqual([
      { kind: 'path', path: { root: 'steps', segments: ['Odd }} name', 'x'] } },
      { kind: 'text', text: ' and ' },
      { kind: 'path', path: { root: 'run', segments: ['id'] } },
    ]);
  });

  it('limits size and placeholder count', () => {
    expect(parseTemplate('x'.repeat(TEMPLATE_LIMITS.maxLength + 1)).ok).toBe(false);
    const many = '{{ event.id }}'.repeat(TEMPLATE_LIMITS.maxPlaceholders + 1);
    expect(parseTemplate(many).ok).toBe(false);
  });

  it('lists the paths a template reads', () => {
    expect(templatePaths('{{ event.id }}-{{ steps["A"].b }}')).toEqual([
      { root: 'event', segments: ['id'] },
      { root: 'steps', segments: ['A', 'b'] },
    ]);
    expect(() => templatePaths('{{ nope }}')).toThrow(TypeError);
  });
});

describe('renderTemplate', () => {
  it('reads event data, step outputs and run fields', () => {
    expect(renderTemplate('{{ event.data.reservationId }}', context).value).toBe('AA-24811');
    expect(renderTemplate('{{ steps["Compose reply"].text }}', context).value).toBe('Hello there');
    expect(renderTemplate('{{ run.correlationId }}', context).value).toBe('cor_01');
    expect(renderTemplate('{{ event.data.tags[1] }}', context).value).toBe('late');
  });

  it('keeps the JSON type of a lone placeholder', () => {
    expect(renderTemplate('{{ event.data.nights }}', context).value).toBe(3);
    expect(renderTemplate('{{ event.data.vip }}', context).value).toBe(false);
    expect(renderTemplate('{{ event.data.address }}', context).value).toEqual({ city: 'London' });
    expect(renderTemplate('{{ event.data.none }}', context)).toEqual({ value: null, warnings: [] });
  });

  it('interpolates values into text', () => {
    const rendered = renderTemplate(
      '{{ event.data.reservationId }}:{{ event.data.nights }}:{{ event.data.vip }}:{{ event.data.address }}:{{ event.data.none }}',
      context,
    );
    expect(rendered.value).toBe('AA-24811:3:false:{"city":"London"}:');
  });

  it('resolves a missing path to null with one warning that names only the path', () => {
    const rendered = renderTemplate('{{ event.data.missing }}', context);
    expect(rendered.value).toBeNull();
    expect(rendered.warnings).toEqual([
      {
        code: 'missing_path',
        path: 'event.data.missing',
        message: 'event.data.missing was not found; used null instead.',
      },
    ]);
  });

  it('renders a missing path inside text as empty and warns once per path', () => {
    const rendered = renderTemplate(
      'A{{ steps["Nope"].x }}B{{ steps["Nope"].x }}C{{ run.flowId }}',
      context,
    );
    expect(rendered.value).toBe('ABC');
    expect(rendered.warnings.map((w) => w.path)).toEqual(['steps["Nope"].x', 'run.flowId']);
  });

  it('treats a step that did not run as missing', () => {
    expect(renderTemplate('{{ steps["Later"].x }}', { ...context, steps: {} }).value).toBeNull();
    expect(renderTemplate('{{ steps["Later"].x }}', { event: {} }).warnings).toHaveLength(1);
  });

  it('never reaches prototypes or methods', () => {
    expect(
      renderTemplate('{{ event.data.reservationId }}', {
        event: { data: Object.create({ reservationId: 'x' }) },
      }).value,
    ).toBeNull();
    expect(renderTemplate('{{ event.data["toString"] }}', context).value).toBeNull();
  });

  it('JSON-escapes values for a JSON body', () => {
    const rendered = renderTemplate(
      '{"note": "{{ event.data.note }}", "n": {{ event.data.nights }}}',
      context,
      {
        encoding: 'json',
      },
    );
    expect(rendered.value).toBe('{"note": "Say \\"hi\\" & bye", "n": 3}');
    expect(JSON.parse(rendered.value as string)).toEqual({ note: 'Say "hi" & bye', n: 3 });
  });

  it('percent-encodes values for a URL', () => {
    const rendered = renderTemplate(
      'https://api.example.com/r/{{ event.data.note }}?u={{ steps["Look up reservation"].unit }}',
      context,
      { encoding: 'url' },
    );
    expect(rendered.value).toBe(
      'https://api.example.com/r/Say%20%22hi%22%20%26%20bye?u=Shoreditch%204.12',
    );
  });

  it.each(['.', '..'])(
    'refuses a URL value that is the dot segment %s, without naming it',
    (value) => {
      const ctx: TemplateContext = { event: { data: { id: value } } };
      const url = 'https://api.example.com/v1/reservations/{{ event.data.id }}/holds';
      let thrown: unknown;
      try {
        renderTemplateText(url, ctx, { encoding: 'url' });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TemplateValueError);
      expect(thrown).toMatchObject({ code: 'dot_segment', path: 'event.data.id' });
      // The value never appears in the message (D-97: no event data in errors).
      expect((thrown as Error).message).not.toMatch(/\.\.|"\."|'\.'/);
      expect(() => renderTemplate(url, ctx, { encoding: 'url' })).toThrow(TemplateValueError);
      // Text and JSON renders are not URLs: the same value is fine there.
      expect(renderTemplateText(url, ctx).value).toContain(`/${value}/`);
    },
  );

  it('keeps URL values that only contain dots among other characters', () => {
    for (const value of ['...', '.a', 'a..', '../x']) {
      const ctx: TemplateContext = { event: { data: { id: value } } };
      expect(
        renderTemplateText('https://x.example/{{ event.data.id }}', ctx, { encoding: 'url' }).value,
      ).toBe(`https://x.example/${encodeURIComponent(value)}`);
    }
  });

  it('throws on an unreadable template', () => {
    expect(() => renderTemplate('{{ nope }}', context)).toThrow("Template can't be read");
  });

  it('accepts a parsed template', () => {
    const parsed = parseTemplate('{{ event.id }}');
    if (!parsed.ok) throw new Error('parse failed');
    expect(renderTemplate(parsed.template, context).value).toBe('evt_01');
  });
});

describe('renderTemplateText', () => {
  it('always returns text', () => {
    expect(renderTemplateText('{{ event.data.nights }}', context).value).toBe('3');
    expect(renderTemplateText('{{ event.data.missing }}', context).value).toBe('');
  });
});

describe('renderTemplateRecord', () => {
  it('renders every value and merges warnings', () => {
    const rendered = renderTemplateRecord(
      {
        reservationId: '{{ event.data.reservationId }}',
        nights: '{{ event.data.nights }}',
        topic: 'early_checkin',
        gone: '{{ event.data.missing }}',
        again: '{{ event.data.missing }}',
      },
      context,
    );
    expect(rendered.value).toEqual({
      reservationId: 'AA-24811',
      nights: 3,
      topic: 'early_checkin',
      gone: null,
      again: null,
    });
    expect(rendered.warnings).toHaveLength(1);
  });
});

describe('templateSchema', () => {
  const required = templateSchema({ label: 'Query', required: 'Set the search query.', max: 50 });
  const optional = templateSchema({ label: 'Body' });

  it('accepts readable templates', () => {
    expect(required.safeParse('{{ event.data.topic }}').success).toBe(true);
    expect(optional.safeParse('').success).toBe(true);
  });

  it('explains an unreadable template', () => {
    const result = required.safeParse('{{ topic }}');
    expect(result.error?.issues[0]?.message).toBe(
      'Query can\'t be read: paths start with event, steps or run, not "topic" in {{ topic }}',
    );
  });

  it('refuses an empty required template and an over-long one', () => {
    expect(required.safeParse('  ').error?.issues[0]?.message).toBe('Set the search query.');
    expect(required.safeParse('x'.repeat(51)).error?.issues[0]?.message).toBe(
      'Query must be at most 50 characters',
    );
  });
});
