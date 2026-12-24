'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Chevron, Icon } from './icons';

/** Copies the text of the code block it sits in. */
export function CopyButton({
  text,
  label = 'Copy',
}: {
  readonly text: string;
  /** The button's word before copying, such as "Copy link". */
  readonly label?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className="wd-copy cpy"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => setCopied(true));
      }}
    >
      <Icon name="copy" size={13} color="#9AA1AE" />
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  );
}

/** Pill tabs over panels (package managers, request languages). */
export function TabSet({
  label,
  tabs,
  panels,
  light = false,
  extra,
}: {
  readonly label: string;
  readonly tabs: readonly string[];
  readonly panels: readonly ReactNode[];
  readonly light?: boolean;
  readonly extra?: readonly ReactNode[];
}) {
  const [active, setActive] = useState(0);
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const next = (active + step + tabs.length) % tabs.length;
    setActive(next);
    refs.current[next]?.focus();
  };
  const list = (
    <div role="tablist" aria-label={label} className="wd-tablist" onKeyDown={onKey}>
      {tabs.map((t, i) => (
        <button
          key={t}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="tab"
          id={`${id}-t${i}`}
          aria-selected={i === active}
          aria-controls={`${id}-p${i}`}
          tabIndex={i === active ? 0 : -1}
          className="wd-pill"
          onClick={() => setActive(i)}
        >
          {t}
        </button>
      ))}
    </div>
  );
  const panel = (
    <div
      key={active}
      role="tabpanel"
      id={`${id}-p${active}`}
      aria-labelledby={`${id}-t${active}`}
      className="wd-panel"
    >
      {panels[active]}
    </div>
  );
  if (extra) {
    // The API reference's request card: tabs and the copy button share the card's header.
    return (
      <div className="wd-codecard">
        <div className="wd-codecard-head">
          {list}
          {extra[active]}
        </div>
        {panel}
      </div>
    );
  }
  return (
    <div className={light ? 'wd-tabset wd-tabset-light' : 'wd-tabset'}>
      {list}
      {panel}
    </div>
  );
}

export interface SearchEntry {
  readonly title: string;
  readonly where: string;
  readonly href: string;
  readonly terms: string;
}

/** Search over the docs, API reference and guides: titles, headings and summaries. */
export function DocsSearch({ entries }: { readonly entries: readonly SearchEntry[] }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const listId = useId();

  const results = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    return entries
      .map((e) => {
        const title = e.title.toLowerCase();
        const hay = `${title} ${e.terms.toLowerCase()}`;
        if (!words.every((w) => hay.includes(w))) return null;
        const score = words.reduce((s, w) => s + (title.includes(w) ? 3 : 1), 0);
        return { e, score };
      })
      .filter((r): r is { e: SearchEntry; score: number } => r !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((r) => r.e);
  }, [entries, query]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        input.current?.focus();
        setOpen(true);
      }
    };
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, []);

  const go = (href: string) => {
    setOpen(false);
    setQuery('');
    router.push(href);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setOpen(false);
      return;
    }
    if (results.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (a + step + results.length) % results.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = results[active];
      if (hit) go(hit.href);
    }
  };

  const showList = open && query.trim() !== '';
  return (
    <div className="wd-search" ref={box}>
      <label className="wd-search-box">
        <Icon name="search" size={16} color="#545A68" />
        <input
          ref={input}
          type="search"
          role="combobox"
          placeholder="Search docs"
          aria-label="Search docs"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && results[active] ? `${listId}-${active}` : undefined}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
        />
        <span className="wd-kbd">⌘K</span>
      </label>
      {showList ? (
        <div id={listId} role="listbox" aria-label="Search results" className="wd-results">
          {results.length === 0 ? (
            <div
              className="wd-noresult"
              role="option"
              aria-selected="false"
              aria-disabled="true"
              tabIndex={-1}
            >
              Nothing matches “{query.trim()}”.
            </div>
          ) : (
            results.map((r, i) => (
              <div
                key={r.href}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                tabIndex={-1}
              >
                <Link
                  href={r.href}
                  className="wd-result"
                  aria-selected={i === active}
                  tabIndex={-1}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => {
                    setOpen(false);
                    setQuery('');
                  }}
                >
                  <span className="wd-result-title">{r.title}</span>
                  <span className="wd-result-where">{r.where}</span>
                </Link>
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Below 900 px the sidebar folds into a button that opens it in place. */
export function MobileNav({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="wd-navbtn docnavbtn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {label}
        <Chevron />
      </button>
      {open ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: closes the panel when a link in it is followed
        // biome-ignore lint/a11y/useKeyWithClickEvents: links inside handle the keyboard
        <div
          id={id}
          className="wd-navpanel"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('a')) setOpen(false);
          }}
        >
          {children}
        </div>
      ) : null}
    </>
  );
}

/** "On this page": marks the heading the reader has scrolled to. */
export function TocLinks({
  items,
}: {
  readonly items: readonly { id: string; text: string; depth: number }[];
}) {
  const [current, setCurrent] = useState(items[0]?.id ?? '');
  useEffect(() => {
    const els = items
      .map((i) => document.getElementById(i.id))
      .filter((e): e is HTMLElement => e !== null);
    if (els.length === 0) return;
    const onScroll = () => {
      let hit = els[0]?.id ?? '';
      for (const el of els) {
        if (el.getBoundingClientRect().top <= 140) hit = el.id;
      }
      setCurrent(hit);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [items]);
  return (
    <>
      {items.map((i) => (
        <a
          key={i.id}
          href={`#${i.id}`}
          className="wd-toc-link toc"
          data-depth={i.depth}
          aria-current={i.id === current ? 'true' : undefined}
        >
          {i.text}
        </a>
      ))}
    </>
  );
}

/** "Was this page helpful?", as in the design: the answer stays on the page. */
export function Feedback() {
  const [voted, setVoted] = useState(false);
  if (voted) {
    return (
      <span className="wd-voted" role="status">
        <Icon name="check" size={18} color="#5C7A00" />
        Thanks, your feedback helps us improve the docs.
      </span>
    );
  }
  return (
    <span className="wd-vote">
      Was this page helpful?
      <button type="button" className="wd-vote-btn fb" onClick={() => setVoted(true)}>
        Yes
      </button>
      <button type="button" className="wd-vote-btn fb" onClick={() => setVoted(true)}>
        No
      </button>
    </span>
  );
}

export interface GuideStepView {
  readonly title: string;
  readonly body: ReactNode;
}

/** A guide's steps: one at a time, with the step list beside them and progress in the hero. */
export function GuideStepper({
  hero,
  steps,
  unit,
  finishHref,
}: {
  readonly hero: ReactNode;
  readonly steps: readonly GuideStepView[];
  readonly unit: string;
  readonly finishHref: string;
}) {
  const [at, setAt] = useState(0);
  const top = useRef<HTMLDivElement>(null);
  const step = steps[at];
  const goTo = (i: number) => {
    setAt(i);
    top.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  return (
    <>
      <section className="wd-guide-hero">
        <div className="wd-guide-hero-in">
          {hero}
          <div
            className="wd-progress"
            role="progressbar"
            aria-label="Progress"
            aria-valuemin={1}
            aria-valuemax={steps.length}
            aria-valuenow={at + 1}
          >
            <div
              className="wd-progress-fill"
              style={{ width: `${((at + 1) / steps.length) * 100}%` }}
              suppressHydrationWarning
            />
          </div>
        </div>
      </section>
      <div className="wd-guide-body" ref={top}>
        <div className="wd-guide-grid">
          <nav aria-label={`Guide ${unit.toLowerCase()}s`} className="wd-gsteps">
            {steps.map((s, i) => (
              <button
                key={s.title}
                type="button"
                className="wd-gst"
                aria-current={i === at ? 'step' : undefined}
                data-state={i < at ? 'done' : i === at ? 'current' : 'todo'}
                onClick={() => goTo(i)}
              >
                <span className="wd-gdot">{i + 1}</span>
                <span>{s.title}</span>
              </button>
            ))}
          </nav>
          {step ? (
            <div className="wd-gmain">
              <div key={at} className="wd-gstep">
                <span className="wd-gstep-count">
                  {unit} {at + 1} of {steps.length}
                </span>
                <h2 className="wd-gstep-h2">{step.title}</h2>
                {step.body}
                <div className="wd-gnav">
                  <span>
                    {at > 0 ? (
                      <button
                        type="button"
                        className="wd-btn-line obtn"
                        onClick={() => goTo(at - 1)}
                      >
                        Previous
                      </button>
                    ) : null}
                  </span>
                  {at < steps.length - 1 ? (
                    <button type="button" className="wd-btn-dark bp" onClick={() => goTo(at + 1)}>
                      Next {unit.toLowerCase()}
                    </button>
                  ) : (
                    <Link href={finishHref} className="wd-btn-dark wd-btn-lime bp">
                      Finish the guide
                    </Link>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

/** The prompt an AI chat opens with: read the page's Markdown, then help with it (D-336). */
export function aiPrompt(markdownUrl: string): string {
  return `Read ${markdownUrl} so I can ask you questions about it. It is a page of the Weir docs. Help me understand it, give examples and help me apply it.`;
}

const AI_CHATS = [
  {
    label: 'Open in ChatGPT',
    url: (p: string) => `https://chatgpt.com/?hints=search&q=${encodeURIComponent(p)}`,
  },
  {
    label: 'Open in Claude',
    url: (p: string) => `https://claude.ai/new?q=${encodeURIComponent(p)}`,
  },
] as const;

/**
 * "Copy page" and its menu (D-336): copy the page as Markdown, view the Markdown, or open the page
 * in an AI chat. `markdownPath` is the page's Markdown twin, such as /docs/quickstart.md.
 */
export function PageActions({
  markdownPath,
  align = 'end',
}: {
  readonly markdownPath: string;
  /** Which edge of the button the menu lines up with: `start` where the button sits at the left. */
  readonly align?: 'start' | 'end';
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const items = useRef<(HTMLElement | null)[]>([]);
  // The chats need the page's full address, known once the page is in a browser.
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);

  useEffect(() => {
    if (state === 'idle') return;
    const t = setTimeout(() => setState('idle'), 1800);
    return () => clearTimeout(t);
  }, [state]);

  useEffect(() => {
    if (!open) return;
    items.current[0]?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

  const copy = async () => {
    setOpen(false);
    try {
      // A ClipboardItem with a promise keeps Safari's user-gesture permission across the fetch.
      // Chrome refuses a blob whose type (text/markdown) differs from the item's (text/plain).
      const text = fetch(markdownPath).then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        return new Blob([await r.text()], { type: 'text/plain' });
      });
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
      } else {
        await navigator.clipboard.writeText(await (await text).text());
      }
      setState('copied');
    } catch {
      setState('failed');
    }
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = items.current.filter((x): x is HTMLElement => x !== null);
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      root.current?.querySelector<HTMLButtonElement>('.wd-pa-more')?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      list[(at + step + list.length) % list.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      list[e.key === 'Home' ? 0 : list.length - 1]?.focus();
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy page';
  return (
    <div className="wd-pa" ref={root}>
      <button type="button" className="wd-pa-main" onClick={() => void copy()}>
        <Icon name={state === 'copied' ? 'check' : 'copy'} size={14} color="#545A68" />
        <span aria-live="polite">{label}</span>
      </button>
      <button
        type="button"
        className="wd-pa-more"
        aria-label="More ways to use this page"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <Chevron />
      </button>
      {open ? (
        <div id={id} role="menu" className="wd-pa-menu" data-align={align} onKeyDown={onMenuKey}>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="wd-pa-item"
            ref={(el) => {
              items.current[0] = el;
            }}
            onClick={() => void copy()}
          >
            <span className="wd-pa-title">Copy page as Markdown</span>
            <span className="wd-pa-desc">For pasting into an AI chat or tool</span>
          </button>
          <a
            role="menuitem"
            tabIndex={-1}
            className="wd-pa-item"
            href={markdownPath}
            target="_blank"
            rel="noopener"
            ref={(el) => {
              items.current[1] = el;
            }}
            onClick={() => setOpen(false)}
          >
            <span className="wd-pa-title">View as Markdown</span>
            <span className="wd-pa-desc">This page as plain text</span>
          </a>
          {AI_CHATS.map((c, i) => (
            <a
              key={c.label}
              role="menuitem"
              tabIndex={-1}
              className="wd-pa-item"
              href={c.url(aiPrompt(`${origin}${markdownPath}`))}
              target="_blank"
              rel="noopener noreferrer"
              ref={(el) => {
                items.current[i + 2] = el;
              }}
              onClick={() => setOpen(false)}
            >
              <span className="wd-pa-title">{c.label}</span>
              <span className="wd-pa-desc">Ask questions about this page</span>
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}
