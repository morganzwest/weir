import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CAUSATION_TREE_COPY, CausationTree, type CausationTreeNode } from './CausationTree';

const html = (node: React.ReactElement) => renderToStaticMarkup(node);
const text = (node: React.ReactElement) =>
  html(node)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const formatTime = (iso: string) => iso.slice(11, 19);

function CustomLink({ href, children }: { href: string; children?: React.ReactNode }) {
  return (
    <a href={href} data-custom-link="">
      {children}
    </a>
  );
}

const chain: CausationTreeNode[] = [
  {
    kind: 'event',
    id: 'evt_1',
    ts: '2026-12-05T10:00:00.000Z',
    name: 'order.placed',
    status: 'accepted',
    source: { kind: 'human', label: 'Morgan West' },
    test: false,
    replayOf: null,
    children: [
      {
        kind: 'turn',
        id: 'turn_1',
        agentId: 'agt_1',
        agentName: 'Concierge',
        outcome: 'called',
        children: [],
      },
      {
        kind: 'run',
        id: 'run_1',
        flowName: 'Order intake',
        flowVersion: 2,
        draftRevision: null,
        status: 'completed',
        test: false,
        children: [
          {
            kind: 'event',
            id: 'evt_2',
            ts: '2026-12-05T10:00:02.000Z',
            name: 'order.confirmed',
            status: 'blocked',
            source: { kind: 'flow', label: 'Order intake' },
            test: true,
            replayOf: 'evt_0',
            children: [],
          },
        ],
      },
    ],
  },
];

describe('CausationTree', () => {
  it('says so when the chain is empty', () => {
    const out = text(<CausationTree nodes={[]} correlationId="cor_1" formatTime={formatTime} />);
    expect(out).toContain(
      'Every event, agent turn and run sharing correlation cor_1 , nested by cause.',
    );
    expect(out).toContain(CAUSATION_TREE_COPY.empty);
  });

  it('nests rows in lists with links, times, labels and statuses', () => {
    const markup = html(
      <CausationTree
        nodes={chain}
        formatTime={formatTime}
        eventHref={(id) => `/events?event=${id}`}
        runHref={(id) => `/runs/${id}`}
        agentHref={(id) => `/agents/${id}`}
      />,
    );
    expect(markup).toContain('aria-label="Causation trace"');
    // Three levels of lists: root, the event's children, the run's children.
    expect(markup.match(/<ul/g)).toHaveLength(3);
    expect(markup).toContain('href="/events?event=evt_1"');
    expect(markup).toContain('href="/runs/run_1"');
    expect(markup).toContain('href="/agents/agt_1"');
    const out = text(<CausationTree nodes={chain} formatTime={formatTime} />);
    expect(out).toContain('order.placed 10:00:00 · Morgan West');
    expect(out).toContain('Concierge called a contract');
    expect(out).toContain('Order intake run_1 · v2 Completed');
    expect(out).toContain('order.confirmed Blocked test replay 10:00:02 · Order intake');
    // Blocked events get the danger avatar; nested rows the corner glyph (hidden from AT).
    expect(markup).toContain('bg-danger-bg');
    expect(markup).toMatch(/lucide-corner-down-right[^"]*" aria-hidden="true"/);
  });

  it('words every turn outcome, with danger and warning tones where they apply (D-123)', () => {
    const turn = (outcome: Extract<CausationTreeNode, { kind: 'turn' }>['outcome']) =>
      html(
        <CausationTree
          nodes={[
            { kind: 'turn', id: 't', agentId: 'a', agentName: 'Concierge', outcome, children: [] },
          ]}
          formatTime={formatTime}
        />,
      );
    for (const outcome of Object.keys(
      CAUSATION_TREE_COPY.turn,
    ) as (keyof typeof CAUSATION_TREE_COPY.turn)[]) {
      expect(turn(outcome)).toContain(CAUSATION_TREE_COPY.turn[outcome]);
    }
    expect(turn('failed')).toContain('text-danger');
    expect(turn('over_budget')).toContain('text-warning');
    expect(turn('replied')).toContain('text-muted-foreground');
  });

  it('marks the highlighted row as current, without a link to itself', () => {
    const markup = html(
      <CausationTree
        nodes={chain}
        highlightId="run_1"
        formatTime={formatTime}
        runHref={(id) => `/runs/${id}`}
      />,
    );
    expect(markup).not.toContain('href="/runs/run_1"');
    expect(markup).toMatch(/aria-current="true"[^>]*>Order intake</);
  });

  it('opens events in place with buttons when asked to', () => {
    const markup = html(
      <CausationTree
        nodes={chain}
        highlightId="evt_2"
        formatTime={formatTime}
        onSelectEvent={() => {}}
        eventHref={(id) => `/events?event=${id}`}
      />,
    );
    expect(markup).toMatch(/<button type="button"[^>]*>order.placed<\/button>/);
    expect(markup).not.toContain('href="/events?event=');
    expect(markup).toMatch(/aria-current="true"[^>]*>order.confirmed</);
  });

  it('uses the given link component', () => {
    const markup = html(
      <CausationTree
        nodes={chain}
        formatTime={formatTime}
        runHref={(id) => `/runs/${id}`}
        linkComponent={CustomLink}
      />,
    );
    expect(markup).toContain('data-custom-link');
  });

  it('caps the indentation of deep chains and notes truncation', () => {
    let deep: CausationTreeNode[] = [];
    for (let i = 12; i >= 0; i -= 1) {
      deep = [
        {
          kind: 'event',
          id: `evt_${i}`,
          ts: '2026-12-05T10:00:00.000Z',
          name: `e.${i}`,
          status: 'accepted',
          source: { kind: 'api', label: 'Key' },
          test: false,
          replayOf: null,
          children: deep,
        },
      ];
    }
    const markup = html(<CausationTree nodes={deep} formatTime={formatTime} truncatedAt={500} />);
    expect(markup).toContain('padding-left:176px');
    expect(markup).not.toContain('padding-left:198px');
    expect(
      text(<CausationTree nodes={deep} formatTime={formatTime} truncatedAt={500} />),
    ).toContain('This chain is longer than 500 events or runs. Only the earliest are shown.');
  });
});
