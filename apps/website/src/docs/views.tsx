// The docs, API reference and guide pages (D-216): each is its design page (design/Docs,
// design/API-Reference, design/Guide) with its slots filled from content/.

import Link from 'next/link';
import type { ComponentType, ReactNode } from 'react';
import { API_EXAMPLES, API_FACTS } from '../../content/api/examples';
import { designPages } from '../site-routes';
import { API_BASE, type ApiOperation, apiTags, type Param } from './api';
import {
  CopyButton,
  DocsSearch,
  Feedback,
  GuideStepper,
  MobileNav,
  PageActions,
  TabSet,
  TocLinks,
} from './client';
import { compileMdx, loadDoc, loadGuide, readContent } from './content';
import { Icon } from './icons';
import { markdownPath } from './markdown';
import { Highlighted, MDX_COMPONENTS } from './mdx';
import { DOC_GROUPS, DOCS_TABS, type DocsTab, docHref, findDoc, neighbours, tabFor } from './nav';
import { searchEntries } from './search-index';
import { headingsOf, longDate, slugify, textOf } from './text';

function design(file: string): ComponentType<{ slots?: Record<string, ReactNode> }> {
  const Page = designPages[file];
  if (Page === undefined) throw new Error(`design/${file}.dc.html is missing`);
  return Page;
}

function DocsTabs({ active }: { readonly active: DocsTab }) {
  return (
    <nav aria-label="Docs sections" className="wd-tabs hide-sm">
      {DOCS_TABS.map((t) => (
        <Link
          key={t.id}
          href={t.href}
          className="wd-tab dtab"
          aria-current={t.id === active ? 'page' : undefined}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

function chrome(active: DocsTab, body: ReactNode) {
  return {
    'docs-tabs': <DocsTabs active={active} />,
    'docs-search': <DocsSearch entries={searchEntries()} />,
    'docs-body': body,
  };
}

// ---------------------------------------------------------------------------------------------
// Docs pages

function DocsNav({ current }: { readonly current: string }) {
  return (
    <>
      {DOC_GROUPS.map((g) => (
        <div key={g.title} className="wd-group">
          <p className="wd-group-title">{g.title}</p>
          {g.items.map((d) => (
            <Link
              key={d.slug}
              href={docHref(d.slug)}
              className="wd-link snav"
              aria-current={d.slug === current ? 'page' : undefined}
            >
              {d.title}
            </Link>
          ))}
        </div>
      ))}
    </>
  );
}

function HelpCard() {
  return (
    <div className="wd-help">
      <span className="wd-help-title">Stuck?</span>
      <span className="wd-help-text">The guides walk through common set-ups step by step.</span>
      <Link href="/guides" className="wd-help-link">
        Browse the guides
      </Link>
    </div>
  );
}

export async function DocsView({ slug }: { readonly slug: string }) {
  const entry = findDoc(slug);
  if (entry === undefined) throw new Error(`no doc ${slug}`);
  const { Content, meta, headings, minutes } = await loadDoc(slug);
  const { prev, next } = neighbours(slug);
  const toc = headings.filter((h) => h.depth === 2);
  const crumbs = slug === '' ? null : entry.group;
  const Page = design('Docs');
  const body = (
    <div className="wd-body">
      <div className="wd-grid">
        <aside className="wd-side sidecol" aria-label="Docs pages">
          <DocsNav current={slug} />
        </aside>
        <div className="wd-main">
          <MobileNav label={`${entry.group} / ${entry.title}`}>
            <DocsNav current={slug} />
          </MobileNav>
          <article className="wd-article">
            <nav aria-label="Breadcrumb" className="wd-crumbs">
              <Link href="/docs" className="toc">
                Docs
              </Link>
              {crumbs ? (
                <>
                  <span aria-hidden="true">/</span>
                  <span>{crumbs}</span>
                </>
              ) : null}
              <span aria-hidden="true">/</span>
              <span aria-current="page">{entry.title}</span>
            </nav>
            <h1 className="wd-h1">{entry.title}</h1>
            <p className="wd-lead">{meta.description}</p>
            <div className="wd-headrow">
              <div className="wd-meta">
                <span>
                  <Icon name="clock" size={15} color="#545A68" />
                  {minutes} minute read
                </span>
                <span>
                  <Icon name="branch" size={15} color="#545A68" />
                  Updated {longDate(meta.updated)}
                </span>
              </div>
              <PageActions markdownPath={markdownPath(entry.href)} />
            </div>
            <Content components={MDX_COMPONENTS} />
            <div className="wd-foot">
              <Feedback />
            </div>
            {prev || next ? (
              <nav aria-label="Previous and next" className="wd-pn-row">
                {prev ? (
                  <Link href={prev.href} className="wd-pn pn">
                    <span className="wd-pn-label">Previous</span>
                    <span className="wd-pn-title">{prev.title}</span>
                  </Link>
                ) : null}
                {next ? (
                  <Link href={next.href} className="wd-pn wd-pn-next pn">
                    <span className="wd-pn-label">Next</span>
                    <span className="wd-pn-title">{next.title}</span>
                  </Link>
                ) : null}
              </nav>
            ) : null}
          </article>
        </div>
        <aside className="wd-toc toccol" aria-label="On this page">
          {toc.length > 0 ? (
            <>
              <p className="wd-toc-title">On this page</p>
              <TocLinks items={toc} />
            </>
          ) : null}
          <HelpCard />
        </aside>
      </div>
    </div>
  );
  return <Page slots={chrome(tabFor(slug), body)} />;
}

// ---------------------------------------------------------------------------------------------
// API reference

const OVERVIEW_COMPONENTS = {
  ...MDX_COMPONENTS,
  h2: ({ children }: { children?: ReactNode }) => (
    <h3 id={slugify(textOf(children))} className="wd-h3">
      {children}
    </h3>
  ),
} as typeof MDX_COMPONENTS;

function ApiNav({ overview }: { readonly overview: readonly { id: string; text: string }[] }) {
  return (
    <>
      <div className="wd-group">
        <p className="wd-group-title">Overview</p>
        <Link href="/docs" className="wd-link snav">
          Introduction
        </Link>
        {overview.map((h) => (
          <a key={h.id} href={`#${h.id}`} className="wd-link snav">
            {h.text}
          </a>
        ))}
      </div>
      {apiTags().map((t) => (
        <div key={t.name} className="wd-group">
          <p className="wd-group-title">{t.name}</p>
          {t.operations.map((op) => (
            <a key={op.operationId} href={`#${op.anchor}`} className="wd-link wd-link-op snav">
              <span className="wd-method" data-method={op.method}>
                {op.method}
              </span>
              {op.summary}
            </a>
          ))}
        </div>
      ))}
    </>
  );
}

function ParamList({
  title,
  params,
}: {
  readonly title: string;
  readonly params: readonly Param[];
}) {
  if (params.length === 0) return null;
  return (
    <>
      <h3 className="wd-params-title">{title}</h3>
      <Params params={params} />
    </>
  );
}

function Params({ params }: { readonly params: readonly Param[] }) {
  return (
    <div className="wd-params">
      {params.map((p) => (
        <div key={p.name} className="wd-param">
          <span className="wd-param-head">
            <span className="wd-param-name">{p.name}</span>
            <span className="wd-param-type">{p.type}</span>
            {p.required ? <span className="wd-param-req">required</span> : null}
          </span>
          {p.description ? <span className="wd-param-desc">{inline(p.description)}</span> : null}
          {p.children.length > 0 ? <Params params={p.children} /> : null}
        </div>
      ))}
    </div>
  );
}

/** Backticked words in the API's descriptions as code. */
function inline(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`)/);
  return parts.map((part, i) =>
    part.startsWith('`') && part.endsWith('`') ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: positional text parts
      <code key={i} className="wd-code">
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}

function CodeCard({
  title,
  code,
  lang,
}: {
  readonly title: string;
  readonly code: string;
  readonly lang: string;
}) {
  return (
    <div className="wd-codecard">
      <div className="wd-status-head">
        <span className="wd-status">{title}</span>
        <span className="wd-status-label">Response</span>
      </div>
      <pre className="wd-pre wd-pre-sm">
        <code>
          <Highlighted code={code} lang={lang} />
        </code>
      </pre>
    </div>
  );
}

async function Operation({ op }: { readonly op: ApiOperation }) {
  const example = API_EXAMPLES[op.operationId];
  if (example === undefined)
    throw new Error(`content/api/examples.ts: no example for ${op.operationId}`);
  const notes = example.notes
    ? await compileMdx(example.notes, `examples.ts (${op.operationId})`)
    : null;
  const requests: { label: string; code: string; lang: string }[] = [
    { label: 'cURL', code: example.curl, lang: 'bash' },
    ...(example.typescript ? [{ label: 'TypeScript', code: example.typescript, lang: 'ts' }] : []),
  ];
  return (
    <section id={op.anchor} className="wd-api-sec" aria-labelledby={`${op.anchor}-title`}>
      <div className="wd-api-col">
        <h2 id={`${op.anchor}-title`} className="wd-api-h2">
          {op.summary}
        </h2>
        <div className="wd-endpoint">
          <span className="wd-verb" data-method={op.method}>
            {op.method}
          </span>
          <span className="wd-endpoint-url">
            {API_BASE}
            {op.path}
          </span>
        </div>
        {op.description ? <p className="wd-p">{inline(op.description)}</p> : null}
        {notes ? <notes.Content components={MDX_COMPONENTS} /> : null}
        <ParamList title="Path parameters" params={op.pathParams} />
        <ParamList title="Query parameters" params={op.queryParams} />
        <ParamList title="Headers" params={op.headerParams} />
        <ParamList title="Body parameters" params={op.bodyParams} />
        <h3 className="wd-params-title">Responses</h3>
        <div className="wd-responses">
          {op.responses.map((r) => (
            <div key={r.status} className="wd-response">
              <span className="wd-response-code" data-error={Number(r.status) >= 400}>
                {r.status}
              </span>
              <span className="wd-response-text">{inline(r.description)}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="wd-api-right">
        <TabSet
          label="Request language"
          tabs={requests.map((r) => r.label)}
          extra={requests.map((r) => <CopyButton key={r.label} text={r.code} />)}
          panels={requests.map((r) => (
            <pre key={r.label} className="wd-pre wd-pre-sm">
              <code>
                <Highlighted code={r.code} lang={r.lang} />
              </code>
            </pre>
          ))}
        />
        <CodeCard title={example.response.status} code={example.response.body} lang="json" />
      </div>
    </section>
  );
}

export async function ApiView() {
  const source = readContent('api', 'overview.mdx');
  const overview = await compileMdx(source, 'content/api/overview.mdx');
  const overviewHeadings = headingsOf(source).filter((h) => h.depth === 2);
  const Page = design('API-Reference');
  const tags = apiTags();
  const firstOp = tags[0]?.operations[0];
  const authExample = `curl ${API_BASE}/v1/runs \\\n  -H "Authorization: Bearer $WEIR_API_KEY"`;
  const nav = <ApiNav overview={overviewHeadings} />;
  const body = (
    <div className="wd-body">
      <div className="wd-grid wd-grid-api">
        <aside className="wd-side sidecol" aria-label="API reference">
          {nav}
        </aside>
        <div className="wd-api">
          <div className="wd-api-top">
            <MobileNav label={firstOp ? `API reference / ${firstOp.summary}` : 'API reference'}>
              {nav}
            </MobileNav>
          </div>
          <section id="intro" className="wd-api-sec wd-api-intro">
            <div className="wd-api-col">
              <nav aria-label="Breadcrumb" className="wd-crumbs">
                <Link href="/docs" className="toc">
                  Docs
                </Link>
                <span aria-hidden="true">/</span>
                <span aria-current="page">API reference</span>
              </nav>
              <div className="wd-headrow">
                <h1 className="wd-h1">API reference</h1>
                <PageActions markdownPath="/api-reference.md" />
              </div>
              <overview.Content components={OVERVIEW_COMPONENTS} />
            </div>
            <div className="wd-api-right">
              <div className="wd-basecard">
                <span className="wd-baselabel">Base URL</span>
                <span className="wd-baseval">{API_BASE}/v1</span>
                <span className="wd-baselabel">Authenticated request</span>
                <pre className="wd-pre wd-pre-sm wd-pre-flush">
                  <code>
                    <Highlighted code={authExample} lang="bash" />
                  </code>
                </pre>
              </div>
              {API_FACTS.length > 0 ? (
                <div className="wd-stats">
                  {API_FACTS.map((f) => (
                    <div key={f.label} className="wd-stat">
                      <span className="wd-stat-label">{f.label}</span>
                      <span className="wd-stat-val">{f.value}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </section>
          {tags.flatMap((t) =>
            t.operations.map((op) => <Operation key={op.operationId} op={op} />),
          )}
        </div>
      </div>
    </div>
  );
  return <Page slots={chrome('api', body)} />;
}

// ---------------------------------------------------------------------------------------------
// Guides

export async function GuideView({ slug }: { readonly slug: string }) {
  const guide = await loadGuide(slug);
  const { meta } = guide;
  const unit = meta.unit ?? 'Step';
  const Page = design('Guide');
  const hero = (
    <>
      <nav aria-label="Breadcrumb" className="wd-guide-crumbs">
        <Link href="/guides" className="fl">
          Guides
        </Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{meta.category}</span>
      </nav>
      <h1 className="wd-guide-h1">{meta.title}</h1>
      <p className="wd-guide-sum">{meta.summary}</p>
      <span className="wd-guide-meta">
        <span>
          <Icon name="clock" size={16} color="#9AA1AE" />
          {meta.minutes} minutes
        </span>
        <span>
          <Icon name="check" size={16} color="#9AA1AE" />
          {guide.steps.length} {unit.toLowerCase()}s
        </span>
        <span className="wd-level" data-level={meta.level}>
          {meta.level}
        </span>
      </span>
      <PageActions markdownPath={markdownPath(`/guides/${slug}`)} align="start" />
    </>
  );
  const steps = guide.steps.map((s) => ({
    title: s.title,
    body: <s.Content components={MDX_COMPONENTS} />,
  }));
  return (
    <Page
      slots={{
        guide: <GuideStepper hero={hero} steps={steps} unit={unit} finishHref="/guides" />,
        'guide-steps': null,
      }}
    />
  );
}
