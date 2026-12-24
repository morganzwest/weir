# Weir docs style

How the public docs and guides (`apps/website/content`) are written. It follows the
[Google developer documentation style guide](https://developers.google.com/style), with the
exceptions in [Where Weir differs](#where-weir-differs).

## Where Weir differs

The Weir conventions (CLAUDE.md, "UI in brief") win over the Google guide on these points:

- **British English** spelling and vocabulary: organisation, authorise, behaviour, licence (noun), cancelled.
- **No em dashes.** Use a colon, a full stop, a comma or parentheses instead.
- **UI words match the console exactly**, including its sentence case and British spelling.
- **Dates** in prose are written `13 December 2026`; in code and meta they are ISO `2026-12-13`.

Everything else follows Google.

## Voice and tone

- Write to the reader as **you**. Use **we** only for Weir the company ("we recommend").
- **Active voice, present tense.** "The gateway refuses the event", not "The event will be refused".
- Conversational and direct, never jokey. No "simply", "just", "easy", "obviously", "please", "note that".
- Short sentences (aim under 25 words). One idea per sentence; one topic per paragraph.
- Put the most important information first: in the page, the section and the sentence.
- Put the condition or goal before the instruction: "To publish the flow, click **Publish**."
- Define a Weir term the first time a page uses it, or link to where it is defined.
- No Latin abbreviations: write "for example", "that is", "and so on", "through".
- Inclusive, plain words: no "whitelist/blacklist", "master/slave", "sanity check", "dummy", "kill" (for processes, say "stop").
- No directional words that depend on layout ("above", "below", "on the right") unless they describe the console itself.

## Page types

Every page is one main type. Say in the first two sentences what the page covers and who it is for.

| Type | Purpose | Shape |
|---|---|---|
| Concept | Explain what something is and why it matters | Short intro, how it works, key terms, limits, what's next |
| Task | Help the reader do one thing | Before you begin, numbered steps, verify the result, what's next |
| Reference | Facts to look up | Tables and lists, consistent entries, minimal prose |
| Tutorial (guide) | Teach by building something end to end | What you build, before you begin, steps, clean up, what's next |

Long pages mix types; keep each section to one type and order them concept, then task, then reference.

## Headings

- Sentence case. No punctuation at the end. No code font unless the heading is a literal name.
- Task headings start with a bare verb: "Create a contract", not "Creating a contract" or "How to create a contract".
- Concept and reference headings are noun phrases: "Risk tiers", "Event envelope".
- Don't skip levels. Each `##` has text under it before any `###`.
- Use the standard section names: **Before you begin**, **What's next**, **Troubleshooting**, **Limits**.

## Procedures

- Numbered list, one action per step. Start each step with an imperative verb.
- Introduce the procedure with a sentence that ends in a colon, or with a task heading.
- Put the location first, then the action: "In **Flows**, click **New flow**."
- Say what happens after a step only when the reader needs to check it.
- Optional steps start with "Optional:".
- End with a way to check it worked.

## UI elements

- Put UI labels in **bold**, exactly as they appear in the console.
- Use **click** for buttons and links, **select** for options, checkboxes and list items, **enter** for typing into a field, **turn on/turn off** for switches. Avoid "choose", "hit" and "press" (except keys).
- Name the element type only when it helps: "click **Publish**", "the **Risk tier** list".

## Code and names

- Code font for code, commands, field and property names, event and contract names, file names, paths, HTTP methods and status codes, environment variables and literal values.
- Introduce every code sample with a sentence that says what it does. After it, explain anything non-obvious.
- Code samples must be complete enough to run or paste. Use placeholders in UPPER_SNAKE_CASE (`WEIR_API_KEY`) and say what to replace.
- Don't put code font in link text unless the link is the code name itself.

## Lists and tables

- Numbered lists for sequences, bulleted lists for everything else.
- Introduce a list or table with a full sentence.
- List items are parallel in grammar. Full sentences end with a full stop; fragments don't.
- Use the serial comma: "events, flows, and agents".
- Tables for facts with two or more attributes. Don't put long prose or procedures in cells.

## Links

- Link text says where it goes: "see [Approvals](/docs/approvals)". Never "click here", "this page" or a bare URL.
- Link a term the first time it appears on a page, not every time.
- Prefer one "What's next" list at the end to scattered "see also" links.

## Numbers, units and time

- Numerals for 10 and above; words for zero to nine in prose, numerals in technical values ("3 retries", "a 30-second timeout").
- Money in pounds in prose (`£12.40`); the API uses integer pence, and docs say so where it matters.
- Times are UTC unless the page says otherwise.

## Notes and callouts

Use `<Callout>` sparingly, at most one or two per page section:

- `tone="info"`: useful context the reader may skip.
- `tone="warning"`: something that can lose data, cost money, or break a run.
- `tone="success"`: confirmation that a step worked.

Don't stack callouts or put a procedure inside one.

## Site mechanics to know

- In a guide, each `## ` heading is one step shown on its own. Text before the first `## ` is never rendered: put the introduction and **Before you begin** in the first step. End the last step with a bold **What's next** line and cards: a `## What's next` heading would become a step of its own.
- Each `<Step>` renders as an `h2`. Use `<Steps>` only where a page's procedure stands at the top level; inside a `##` section, use a numbered list.
- A new MDX component needs a Markdown meaning in `apps/website/src/docs/markdown.ts`, or the Markdown tests fail.

## Accessibility

- Every image and diagram has alt text that says what it shows.
- Don't rely on colour alone ("the red badge"). Name the status word too.
- Tables have a header row.

## For AI readers

Every page is also served as Markdown (`/docs/<slug>.md`) and listed in `/llms.txt`. Write so a
page stands alone: state the subject in the opening paragraph, avoid "as mentioned earlier", and
spell out names instead of relying on a nearby picture.

## Checklist before you submit

- [ ] Opening says what the page covers and who it's for.
- [ ] Headings are sentence case; task headings start with a verb.
- [ ] Active voice, present tense, second person.
- [ ] No em dashes, no Latin abbreviations, no "simply" or "just".
- [ ] Every UI label is bold and matches the console.
- [ ] Every claim matches the code, or SPEC.md.
- [ ] Links have descriptive text, and `pnpm --filter @weir/website build` passes the link check.
- [ ] On docs pages, `meta.updated` is today's date. Guides have no date; update `minutes` if the length changed.
