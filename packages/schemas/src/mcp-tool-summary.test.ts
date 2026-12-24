import { describe, expect, it } from 'vitest';
import {
  cleanToolSummary,
  MCP_TOOL_SUMMARY_LIMITS,
  shortToolDescription,
} from './mcp-tool-summary';

const words = (text: string) => text.replace(/…$/u, '').split(' ').length;

describe('shortToolDescription (D-305 fallback)', () => {
  it('keeps a short first sentence whole, without its full stop', () => {
    expect(shortToolDescription('Lists free rooms for a date range. Uses the PMS v2 API.')).toBe(
      'Lists free rooms for a date range',
    );
  });

  it('cuts a long sentence to 10 words with an ellipsis', () => {
    const out = shortToolDescription(
      'Search the knowledge base of the property management system for documents, policies and procedures matching a free-text query',
    );
    expect(out).toBe('Search the knowledge base of the property management system for…');
    expect(words(out)).toBe(MCP_TOOL_SUMMARY_LIMITS.words);
  });

  it('flattens newlines and keeps within 80 characters', () => {
    const long = `${'Supercalifragilistic '.repeat(8)}end.`;
    const out = shortToolDescription(`\n  ${long}\n`);
    expect(out.length).toBeLessThanOrEqual(MCP_TOOL_SUMMARY_LIMITS.chars);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toContain('\n');
  });

  it('does not split at a dot inside a word, and is empty for no description', () => {
    expect(shortToolDescription('Reads v1.2 bookings')).toBe('Reads v1.2 bookings');
    expect(shortToolDescription('   ')).toBe('');
  });
});

describe('cleanToolSummary (D-305 validation)', () => {
  it('strips quotes, labels, Markdown and the trailing full stop', () => {
    expect(cleanToolSummary('"Lists free rooms for a date range."')).toBe(
      'Lists free rooms for a date range',
    );
    expect(cleanToolSummary('Summary: **Creates a housekeeping task**')).toBe(
      'Creates a housekeeping task',
    );
    expect(cleanToolSummary('“Finds a guest’s booking”\n')).toBe('Finds a guest’s booking');
  });

  it('joins lines and cuts to 10 words and 80 characters', () => {
    const out = cleanToolSummary(
      'Looks up a booking\nby reference and returns guest, room, dates and balance due today',
    );
    expect(out).toBe('Looks up a booking by reference and returns guest, room');
    expect(out?.split(' ')).toHaveLength(10);
    expect((cleanToolSummary('word '.repeat(40)) ?? '').length).toBeLessThanOrEqual(80);
  });

  it('refuses an answer with nothing usable', () => {
    expect(cleanToolSummary('')).toBeNull();
    expect(cleanToolSummary('  "" ')).toBeNull();
    expect(cleanToolSummary('...')).toBeNull();
    expect(cleanToolSummary('<>{}')).toBeNull();
  });
});
