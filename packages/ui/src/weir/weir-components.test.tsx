import { Inbox, Zap } from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EmptyState } from './EmptyState';
import { HashText, shortenHash } from './HashText';
import { JsonView } from './JsonView';
import { KpiCard } from './KpiCard';
import { LiveDot } from './LiveDot';
import { PageHeader } from './PageHeader';
import { RiskBadge } from './RiskBadge';
import { SourceLabel } from './SourceLabel';
import { StatusBadge } from './StatusBadge';
import { STATUSES } from './status-map';

const html = (node: React.ReactElement) => renderToStaticMarkup(node);
const text = (node: React.ReactElement) => html(node).replace(/<[^>]+>/g, '');

describe('StatusBadge', () => {
  it.each(STATUSES)('renders %s with a hidden icon and a word', (status) => {
    const markup = html(<StatusBadge status={status} />);
    expect(markup).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(text(<StatusBadge status={status} />).length).toBeGreaterThan(0);
  });

  it('spins in-progress icons only', () => {
    expect(html(<StatusBadge status="running" />)).toContain('animate-spin');
    expect(html(<StatusBadge status="completed" />)).not.toContain('animate-spin');
  });

  it('keeps the style when the word is overridden', () => {
    const markup = html(<StatusBadge status="cancelled" label="Run cancelled" />);
    expect(markup).toContain('bg-secondary');
    expect(text(<StatusBadge status="cancelled" label="Run cancelled" />)).toBe('Run cancelled');
  });

  it('renders unknown statuses legibly', () => {
    expect(text(<StatusBadge status="on_hold" />)).toBe('On hold');
  });
});

describe('RiskBadge', () => {
  it.each([
    ['low', 'Low risk', 'bg-success-bg'],
    ['medium', 'Medium risk', 'bg-warning-bg'],
    ['high', 'High risk', 'bg-danger-bg'],
  ] as const)('labels %s risk', (risk, word, tone) => {
    expect(text(<RiskBadge risk={risk} />)).toBe(word);
    expect(html(<RiskBadge risk={risk} />)).toContain(tone);
  });
});

describe('SourceLabel', () => {
  it('marks agents with the agent avatar and their name', () => {
    const markup = html(<SourceLabel kind="agent" label="Concierge" />);
    expect(markup).toContain('bg-agent-bg');
    expect(text(<SourceLabel kind="agent" label="Concierge" />)).toBe('Concierge');
  });

  it.each([
    ['flow', 'Flow'],
    ['webhook', 'Webhook'],
    ['schedule', 'Schedule'],
    ['human', 'Person'],
    ['api', 'HTTP API'],
    ['channel', 'Channel'],
    ['mcp', 'MCP'],
  ])('uses the default word for %s', (kind, word) => {
    expect(text(<SourceLabel kind={kind} />)).toBe(word);
    expect(html(<SourceLabel kind={kind} />)).not.toContain('bg-agent-bg');
  });

  it('falls back to the raw kind', () => {
    expect(text(<SourceLabel kind="carrier-pigeon" />)).toBe('carrier-pigeon');
  });
});

describe('JsonView', () => {
  it('renders payload markup as inert text', () => {
    const markup = html(<JsonView value={{ note: '<script>alert(1)</script>' }} />);
    expect(markup).not.toContain('<script>');
    expect(markup).toContain('&lt;script&gt;');
  });

  it('is a named, focusable region', () => {
    const markup = html(<JsonView value={{}} label="Event payload" />);
    expect(markup).toMatch(/^<section/);
    expect(markup).toContain('aria-label="Event payload"');
    expect(markup).toContain('tabindex="0"');
  });
});

describe('HashText', () => {
  it('shortens only when asked and when longer than the limit', () => {
    expect(shortenHash('abcdef0123456789', 8)).toBe('abcdef01…');
    expect(shortenHash('abcdef01', 8)).toBe('abcdef01');
    expect(shortenHash('abcdef0123456789')).toBe('abcdef0123456789');
  });

  it('keeps the full value for screen readers and the tooltip', () => {
    const markup = html(
      <HashText value="abcdef0123456789" chars={8} copyable label="entry hash" />,
    );
    expect(markup).toContain('title="abcdef0123456789"');
    expect(markup).toContain('<span class="sr-only">abcdef0123456789</span>');
    expect(markup).toContain('aria-label="Copy entry hash"');
  });
});

describe('layout components', () => {
  it('EmptyState has a heading, help and action', () => {
    const markup = html(
      <EmptyState
        icon={Inbox}
        title="No events yet"
        description="Send one to see the gateway at work."
        action={<button type="button">Send event</button>}
        headingLevel={2}
      />,
    );
    expect(markup).toContain('<h2');
    expect(markup).toContain('No events yet');
    expect(markup).toContain('Send event');
  });

  it('PageHeader renders an h1 with description and actions', () => {
    const markup = html(
      <PageHeader title="Events" description="Everything that happened." actions="Send" />,
    );
    expect(markup).toMatch(/<h1[^>]*>Events<\/h1>/);
    expect(markup).toContain('Everything that happened.');
  });

  it('KpiCard links the whole card when given href', () => {
    const markup = html(<KpiCard label="Events" value="1,204" icon={Zap} href="/events" />);
    expect(markup).toContain('href="/events"');
    expect(text(<KpiCard label="Events" value="1,204" />)).toBe('Events1,204');
  });

  it('LiveDot always says its state', () => {
    expect(text(<LiveDot live />)).toBe('Live');
    expect(text(<LiveDot live={false} showLabel={false} />)).toBe('Paused');
    expect(html(<LiveDot live />)).toContain('animate-live-pulse');
    expect(html(<LiveDot live={false} />)).not.toContain('animate-live-pulse');
  });
});
