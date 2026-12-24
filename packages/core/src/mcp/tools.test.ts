import type { ContractJsonSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { findMcpTool, type McpToolSource, mcpToolsFor } from './tools';

const schema = (name: string): ContractJsonSchema => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: name,
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
});

const source = (name: string, title = 'Title', description = ''): McpToolSource => ({
  name,
  title,
  description,
  jsonSchema: schema(name),
  risk: 'medium',
});

describe('mcpToolsFor (FR-33, D-41, D-164)', () => {
  const sources = [
    source('guest.issue.report', 'Report a fault in an apartment', 'Log a fault.'),
    source('guest.checkin.early_request', 'Request early check-in', 'Ask operations.'),
  ];

  it('lists every active contract as a tool, by contract name, when the key has no allow-list', () => {
    const entries = mcpToolsFor(sources, null);
    expect(entries.map((e) => e.tool.name)).toEqual([
      'guest_checkin_early_request',
      'guest_issue_report',
    ]);
    expect(entries[0]).toEqual({
      contractName: 'guest.checkin.early_request',
      tool: {
        name: 'guest_checkin_early_request',
        title: 'Request early check-in',
        description:
          'Request early check-in. Ask operations. Publishes guest.checkin.early_request and returns the event ID, the correlation ID and the runs it started.',
        inputSchema: schema('guest.checkin.early_request'),
        annotations: {
          title: 'Request early check-in',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
    });
  });

  it('honours the allow-list', () => {
    expect(mcpToolsFor(sources, ['guest.issue.report']).map((e) => e.contractName)).toEqual([
      'guest.issue.report',
    ]);
    expect(mcpToolsFor(sources, ['other.contract'])).toEqual([]);
  });

  it('exposes only the first contract when two names map to one tool name', () => {
    const entries = mcpToolsFor([source('a_b.c'), source('a.b_c')], null);
    expect(entries.map((e) => [e.contractName, e.tool.name])).toEqual([['a.b_c', 'a_b_c']]);
  });

  it('finds a tool by its name only', () => {
    const entries = mcpToolsFor(sources, null);
    expect(findMcpTool(entries, 'guest_issue_report')?.contractName).toBe('guest.issue.report');
    expect(findMcpTool(entries, 'guest.issue.report')).toBeNull();
  });
});
