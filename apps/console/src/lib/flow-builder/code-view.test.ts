import { blankFlowDraft, type FlowDraft } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { codeFileName, flowCode, versionLabel } from './code-view';

describe('Code view helpers', () => {
  it('labels the version as the prototype does', () => {
    expect(versionLabel(null, true)).toBe('draft');
    expect(versionLabel(3, false)).toBe('v3');
    expect(versionLabel(3, true)).toBe('v3 + unpublished changes');
  });

  it('names the download after the flow', () => {
    expect(codeFileName('Early check-in request')).toBe('early-check-in-request.ts');
    expect(codeFileName('  ')).toBe('flow.ts');
  });

  it('generates code for a draft with problems, naming agents and marking errors', () => {
    const blank = blankFlowDraft({ kind: 'event', name: 'guest.reply.requested' });
    const draft: FlowDraft = {
      ...blank,
      nodes: [
        ...blank.nodes,
        {
          id: 'n2',
          type: 'agent',
          name: 'Compose reply',
          x: 400,
          y: 180,
          cfg: { agentId: 'ag_01kbqz3t5ee8j9w0r5w1y2z3a4', instruction: '', decisions: [] },
        },
      ],
      edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
    };
    const code = flowCode({
      flowId: 'flw_01kbqz3t5ee8j9w0r5w1y2z3a4',
      name: 'Guest reply',
      description: 'Writes to the guest.',
      currentVersion: null,
      unpublished: true,
      draft,
      agents: [{ id: 'ag_01kbqz3t5ee8j9w0r5w1y2z3a4', name: 'Guest Experience' }],
      issues: [
        {
          severity: 'error',
          code: 'step_config',
          message: 'Write the instruction for this step.',
          nodeId: 'n2',
        },
        { severity: 'warning', code: 'step_config', message: 'Only a warning.', nodeId: 'n2' },
      ],
    });
    expect(code).toContain('// Guest reply · draft\n// Writes to the guest.');
    expect(code).toContain('  // Problem: Write the instruction for this step.\n');
    expect(code).not.toContain('Only a warning.');
    expect(code).toContain('agentId: "ag_01kbqz3t5ee8j9w0r5w1y2z3a4", // Guest Experience');
  });
});
