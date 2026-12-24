// D-325: a test turn follows read-only lookups as a live turn does (D-267), so the agent can look
// something up and then hand off or call a contract; without read-only tools the first call is
// captured, as before. Scripted models, fake connector tools, no database.

import type { AgentId, OrgId, WorkspaceId } from '@weir/db';
import { agentTestCaseInputSchema, DEFAULT_REPLY_STYLE } from '@weir/schemas';
import { createFakeClock, scriptedProviders, textReply, toolCallReply } from '@weir/testing';
import { describe, expect, it } from 'vitest';
import type { ConnectorTools, ResolvedConnectorTool } from '../connectors/mcp-tools';
import { NO_TOOL_POLICY } from '../connectors/tool-types';
import type { TurnContract } from './prompt';
import { runAgentTestTurn } from './test-turn';
import type { LlmTurnAgent } from './turn-store';

const ORG = 'org_01m9am5zzpebzarrg2n13391ht' as OrgId;
const WS = 'ws_01m9am5zzpebzarrg2n13391hv' as WorkspaceId;

const agent: LlmTurnAgent = {
  kind: 'llm',
  id: 'ag_01m9am77rremnb0hz8wskgk33c' as AgentId,
  name: 'Guest Experience',
  status: 'active',
  deleted: false,
  handoffOnFailure: true,
  version: 1,
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'Help guests.',
  temperature: 0,
  maxTokens: 500,
  dailyBudgetPence: 100,
  replyStyle: { ...DEFAULT_REPLY_STYLE },
  maxToolCalls: 3,
};

const contract = (name: string): TurnContract => ({
  name,
  version: 1,
  title: name,
  description: name,
  jsonSchema: { type: 'object', additionalProperties: true },
});
const contracts = [contract('ops.list_tickets'), contract('conversation.handoff')];

function fakeTools(output: Record<string, unknown> | null): {
  tools: ConnectorTools;
  called: string[];
} {
  const called: string[] = [];
  const tools: ConnectorTools = {
    async resolve(_tenant, contractName) {
      if (contractName !== 'ops.list_tickets') return null;
      return {
        kind: 'hubspot',
        action: 'get_contact',
        portalId: '1',
        uiDomain: 'app.hubspot.com',
        orgId: ORG,
        workspaceId: WS,
        connectionId: 'c1',
        connectionName: 'Operations System',
        tool: 'list_tickets',
        contractName,
        annotations: { readOnlyHint: true },
        requireApproval: false,
        needsApproval: false,
        policy: NO_TOOL_POLICY,
      } as unknown as ResolvedConnectorTool;
    },
    async call(tool) {
      called.push(tool.contractName);
      if (!output) throw new Error('not reached');
      return { output, cached: false, redaction: null };
    },
  };
  return { tools, called };
}

const testCase = (allowReadOnlyTools: boolean) =>
  agentTestCaseInputSchema.parse({
    name: 'Heating',
    message: 'The heating is off in my apartment.',
    allowReadOnlyTools,
    expect: {},
  });

async function run(script: ReturnType<typeof textReply>[], allow: boolean, tools: ConnectorTools) {
  const providers = scriptedProviders(script);
  const result = await runAgentTestTurn(
    {
      orgId: ORG,
      workspaceId: WS,
      agent,
      contracts,
      sources: [],
      policy: { redactPii: false, piiFields: [], piiDetect: false },
      timeZone: 'Europe/London',
      test: testCase(allow),
      keyPrefix: 'test:run:case',
      lastAttempt: true,
      signal: new AbortController().signal,
    },
    {
      keys: { resolve: async () => null },
      adapters: (provider: keyof typeof providers.adapters) => providers.adapters[provider],
      fakeProviders: true,
      clock: createFakeClock('2026-12-09T10:00:00.000Z'),
      connectorTools: tools,
    } as never,
  );
  return { result, providers };
}

describe('runAgentTestTurn tool loop (D-325)', () => {
  it('looks something up, then hands off with the reply it wrote', async () => {
    const { tools, called } = fakeTools({ tickets: [{ status: 'open', visit: 'tomorrow 10am' }] });
    const { result } = await run(
      [
        toolCallReply('ops.list_tickets', { unit: 'A1' }),
        toolCallReply(
          'conversation.handoff',
          { reason: 'URGENT: no heating' },
          { text: 'An engineer is booked for tomorrow at 10am.' },
        ),
      ],
      true,
      tools,
    );
    expect(called).toEqual(['ops.list_tickets']);
    expect(result.observation.action).toBe('handed_off');
    expect(result.observation.call?.contract).toBe('conversation.handoff');
    expect(result.observation.reply).toContain('An engineer is booked for tomorrow at 10am.');
    expect(result.toolRan).toBe(false);
  });

  it('answers from a lookup and reports the lookup as the call that ran', async () => {
    const { tools } = fakeTools({ tickets: [] });
    const { result } = await run(
      [toolCallReply('ops.list_tickets', {}), textReply('Nothing is booked yet.')],
      true,
      tools,
    );
    expect(result.observation.action).toBe('called_contract');
    expect(result.observation.call?.contract).toBe('ops.list_tickets');
    expect(result.observation.reply).toBe('Nothing is booked yet.');
    expect(result.toolRan).toBe(true);
  });

  it('stops looking things up at maxToolCalls and asks for words only', async () => {
    const { tools, called } = fakeTools({ tickets: [] });
    const { result, providers } = await run(
      [
        toolCallReply('ops.list_tickets', {}),
        toolCallReply('ops.list_tickets', {}),
        toolCallReply('ops.list_tickets', {}),
        toolCallReply('ops.list_tickets', {}, { text: 'Here is what I found.' }),
      ],
      true,
      tools,
    );
    expect(called).toHaveLength(3);
    expect(providers.calls).toHaveLength(4);
    expect(result.observation.reply).toBe('Here is what I found.');
  });

  it('captures the first call without running it when read-only tools are off', async () => {
    const { tools, called } = fakeTools({ tickets: [] });
    const { result } = await run([toolCallReply('ops.list_tickets', {})], false, tools);
    expect(called).toEqual([]);
    expect(result.observation.action).toBe('called_contract');
    expect(result.toolRan).toBe(false);
  });
});
