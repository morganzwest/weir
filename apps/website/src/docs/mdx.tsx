// The components MDX content renders with (D-216), styled as the design's docs article.

import Link from 'next/link';
import {
  Children,
  type ComponentProps,
  type ComponentType,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react';
import { CopyButton, TabSet } from './client';
import { highlight, languageOf } from './highlight';
import { Icon, type IconName } from './icons';
import { slugify, textOf } from './text';

type Props<T extends keyof React.JSX.IntrinsicElements> = ComponentProps<T>;

// ---------------------------------------------------------------------------------------------
// Code

interface CodeInfo {
  readonly code: string;
  readonly lang: string | undefined;
  readonly title: string | undefined;
  readonly tab: string | undefined;
}

const META_ATTR = /(\w+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;

function parseMeta(meta: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of (meta ?? '').matchAll(META_ATTR)) {
    if (m[1]) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

/** The code, language and title of a fenced block (MDX's <pre><code class="language-x">). */
function codeInfo(pre: ReactNode): CodeInfo | null {
  if (!isValidElement<{ children?: ReactNode }>(pre)) return null;
  const code = Children.toArray(pre.props.children).find(isValidElement) as
    | ReactElement<{ className?: string; children?: ReactNode; 'data-meta'?: string }>
    | undefined;
  if (code === undefined) return null;
  const lang = /language-([\w-]+)/.exec(code.props.className ?? '')?.[1];
  const meta = parseMeta(code.props['data-meta']);
  return {
    code: textOf(code.props.children).replace(/\n$/, ''),
    lang,
    title: meta.title,
    tab: meta.tab,
  };
}

function headerLabel(info: CodeInfo): string {
  if (info.title) return info.title;
  const kind = languageOf(info.lang);
  if (kind === 'shell') return 'terminal';
  if (kind === 'ts') return 'TypeScript';
  return info.lang ?? 'text';
}

export function Highlighted({
  code,
  lang,
}: {
  readonly code: string;
  readonly lang?: string | undefined;
}) {
  return (
    <>
      {highlight(code, lang).map((t, i) =>
        t.kind ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional and never reorder
          <span key={i} className={`tk-${t.kind}`}>
            {t.text}
          </span>
        ) : (
          t.text
        ),
      )}
    </>
  );
}

function CodeBlock({ info }: { readonly info: CodeInfo }) {
  return (
    <div className="wd-codeblock">
      <div className="wd-codehead">
        <span className="wd-codetitle">{headerLabel(info)}</span>
        <CopyButton text={info.code} />
      </div>
      <pre className="wd-pre">
        <code>
          <Highlighted code={info.code} lang={info.lang} />
        </code>
      </pre>
    </div>
  );
}

function Pre(props: Props<'pre'>) {
  const info = codeInfo(<pre {...props} />);
  if (info === null) return <pre className="wd-pre">{props.children}</pre>;
  return <CodeBlock info={info} />;
}

/** Fenced blocks shown one at a time under pill tabs; each block's tab="…" (or title) names it. */
function CodeTabs({
  label = 'Code',
  children,
}: {
  readonly label?: string;
  readonly children?: ReactNode;
}) {
  const infos = Children.toArray(children)
    .map(codeInfo)
    .filter((i): i is CodeInfo => i !== null);
  return (
    <TabSet
      label={label}
      light
      tabs={infos.map((i) => i.tab ?? i.title ?? i.lang ?? 'text')}
      panels={infos.map((i) => (
        <CodeBlock key={i.code} info={{ ...i, title: i.tab ? i.title : undefined }} />
      ))}
    />
  );
}

// ---------------------------------------------------------------------------------------------
// Prose

function Heading({
  level,
  children,
}: {
  readonly level: 2 | 3 | 4;
  readonly children?: ReactNode;
}) {
  const id = slugify(textOf(children));
  if (level === 2)
    return (
      <h2 id={id} className="wd-h2">
        {children}
      </h2>
    );
  if (level === 3)
    return (
      <h3 id={id} className="wd-h3">
        {children}
      </h3>
    );
  return <h4 className="wd-h4">{children}</h4>;
}

function A({ href = '', children, ...rest }: Props<'a'>) {
  if (href.startsWith('/')) {
    return (
      <Link href={href} className="wd-a">
        {children}
      </Link>
    );
  }
  if (href.startsWith('#')) {
    return (
      <a href={href} className="wd-a" {...rest}>
        {children}
      </a>
    );
  }
  return (
    <a href={href} className="wd-a" target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

const TONE_ICON: Record<string, { name: IconName; color: string }> = {
  info: { name: 'book', color: '#2A4BD7' },
  warning: { name: 'bell', color: '#FF7A59' },
  success: { name: 'check', color: '#5C7A00' },
};

/** A boxed note: info (blue, the default), warning (coral) or success (green). */
function Callout({
  title,
  tone = 'info',
  children,
}: {
  readonly title?: string;
  readonly tone?: 'info' | 'warning' | 'success';
  readonly children?: ReactNode;
}) {
  const icon = TONE_ICON[tone] ?? { name: 'book' as const, color: '#2A4BD7' };
  return (
    <div className="wd-callout" data-tone={tone} role="note">
      <Icon name={icon.name} color={icon.color} />
      <div className="wd-callout-body">
        {title ? <span className="wd-callout-title">{title}</span> : null}
        <div className="wd-callout-text">{children}</div>
      </div>
    </div>
  );
}

/** A Callout's paragraphs take its own type size, so <p> inside reads as the design's span. */
function P(props: Props<'p'>) {
  return <p className="wd-p">{props.children}</p>;
}

// ---------------------------------------------------------------------------------------------
// Steps, chains, cards, checklists

interface StepProps {
  readonly title: string;
  readonly children?: ReactNode;
}

/** A step of <Steps>; on its own it renders as a heading and its content. */
function Step({ title, children }: StepProps) {
  return (
    <>
      <h2 id={slugify(title)} className="wd-h2">
        {title}
      </h2>
      {children}
    </>
  );
}

/** Numbered steps joined by a rail, as the design's Quickstart. */
function Steps({ children }: { readonly children?: ReactNode }) {
  const steps = Children.toArray(children).filter((c): c is ReactElement<StepProps> =>
    isValidElement<StepProps>(c),
  );
  return (
    <div className="wd-steps">
      {steps.map((s, i) => (
        <div key={s.props.title} className="wd-step">
          <div className="wd-step-rail">
            <span className="wd-step-num">{i + 1}</span>
            <span className="wd-step-line" />
          </div>
          <div className="wd-step-body">
            <h2 id={slugify(s.props.title)} className="wd-h2">
              {s.props.title}
            </h2>
            {s.props.children}
          </div>
        </div>
      ))}
    </div>
  );
}

interface ChainItem {
  readonly label: string;
  readonly kind?: 'agent' | 'person';
}

/** A run drawn as chips: plain steps, agent steps (lime) and people (coral). */
function Chain({
  items,
  label = 'Flow',
}: {
  readonly items: readonly (ChainItem | string)[];
  readonly label?: string;
}) {
  const seen = new Map<string, number>();
  const list = items.map((i) => {
    const item = typeof i === 'string' ? { label: i } : i;
    // A label can repeat in a chain (agent, then agent): count repeats for a stable key.
    const count = (seen.get(item.label) ?? 0) + 1;
    seen.set(item.label, count);
    return { ...item, key: `${item.label}#${count}` };
  });
  return (
    <div
      className="wd-chain"
      role="img"
      aria-label={`${label}: ${list.map((i) => i.label).join(', then ')}`}
    >
      {list.map((i, n) => (
        <Fragment key={i.key}>
          {n > 0 ? <span className="wd-chain-sep" /> : null}
          <span className="wd-chip" data-kind={i.kind}>
            {i.label}
          </span>
        </Fragment>
      ))}
    </div>
  );
}

function Cards({ children }: { readonly children?: ReactNode }) {
  return <div className="wd-cards">{children}</div>;
}

const CARD_ICONS = new Set<string>([
  'robot',
  'plug',
  'terminal',
  'code',
  'book',
  'branch',
  'check',
  'bell',
  'clock',
  'search',
  'copy',
]);

/** A linked card: icon (robot, plug, terminal, code, book, branch, check, bell, clock), title, text. */
function Card({
  href,
  title,
  icon = 'book',
  children,
}: {
  readonly href: string;
  readonly title: string;
  readonly icon?: string;
  readonly children?: ReactNode;
}) {
  const name = (CARD_ICONS.has(icon) ? icon : 'book') as IconName;
  const inner = (
    <>
      <Icon name={name} size={22} accent="#5C7A00" />
      <span className="wd-card-title">{title}</span>
      <span className="wd-card-text">{children}</span>
    </>
  );
  return href.startsWith('/') ? (
    <Link href={href} className="wd-card pn">
      {inner}
    </Link>
  ) : (
    <a href={href} className="wd-card pn" target="_blank" rel="noopener noreferrer">
      {inner}
    </a>
  );
}

/** Tick boxes for a guide step: the reader's own progress, kept on the page. */
function Checklist({ items }: { readonly items: readonly string[] }) {
  return (
    <div className="wd-checks">
      {items.map((c) => (
        <label key={c} className="wd-check">
          <input type="checkbox" />
          {c}
        </label>
      ))}
    </div>
  );
}

export const MDX_COMPONENTS: Record<string, ComponentType<never>> = {
  h1: (p: Props<'h2'>) => <Heading level={2}>{p.children}</Heading>,
  h2: (p: Props<'h2'>) => <Heading level={2}>{p.children}</Heading>,
  h3: (p: Props<'h3'>) => <Heading level={3}>{p.children}</Heading>,
  h4: (p: Props<'h4'>) => <Heading level={4}>{p.children}</Heading>,
  p: P,
  a: A,
  ul: (p: Props<'ul'>) => <ul className="wd-list">{p.children}</ul>,
  ol: (p: Props<'ol'>) => <ol className="wd-list">{p.children}</ol>,
  li: (p: Props<'li'>) => <li className="wd-li">{p.children}</li>,
  code: (p: Props<'code'>) => <code className="wd-code">{p.children}</code>,
  pre: Pre,
  strong: (p: Props<'strong'>) => <strong className="wd-strong">{p.children}</strong>,
  hr: () => <hr className="wd-hr" />,
  blockquote: (p: Props<'blockquote'>) => <Callout>{p.children}</Callout>,
  table: (p: Props<'table'>) => (
    <div className="wd-table-wrap">
      <table className="wd-table">{p.children}</table>
    </div>
  ),
  Callout,
  CodeTabs,
  Steps,
  Step,
  Chain,
  Cards,
  Card,
  Checklist,
} as unknown as Record<string, ComponentType<never>>;
