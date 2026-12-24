// Plain-language sentence for a step card on the canvas (D-306): what the step does, in words a
// non-technical builder reads, with the values it uses as chips instead of template syntax. The
// technical summary (`definition.summary`) stays the card's tooltip and the code view's text.

import { choiceOfPort } from '@weir/schemas';
import { RECORD_OP_LABELS, RECORD_SYSTEMS } from './inspector-forms';
import type { BuilderContext, BuilderNode } from './registry';
import { humanDuration, jevStepQuestions, jevStepSummary } from './registry';

/** A run of text, or a value the step uses (`raw` is the template or ID behind it). */
export type SentencePart = { text: string } | { value: string; raw: string };

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const TEMPLATE = /\{\{\s*([^}]+?)\s*\}\}/g;

/** `event.data.guest_phone` → `Guest phone`; `steps["Classify"].decision` → `Decision`. */
export function valueLabel(path: string): string {
  const last =
    path
      .replace(/\[\s*["']([^"']+)["']\s*\]/g, '.$1')
      .split('.')
      .map((s) => s.trim())
      .filter((s) => s !== '' && !/^\d+$/.test(s))
      .at(-1) ?? path;
  const words = last
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0]?.toUpperCase() + words.slice(1) : path;
}

/** Text with `{{ … }}` templates turned into value chips. */
export function templateParts(source: string): SentencePart[] {
  const parts: SentencePart[] = [];
  let at = 0;
  for (const match of source.matchAll(TEMPLATE)) {
    const index = match.index ?? 0;
    if (index > at) parts.push({ text: source.slice(at, index) });
    parts.push({ value: valueLabel(match[1] ?? ''), raw: match[0] });
    at = index + match[0].length;
  }
  if (at < source.length) parts.push({ text: source.slice(at) });
  return parts;
}

/** A setting that is either a template (chip) or a literal (chip with its own text). */
function settingParts(source: string, fallback: string): SentencePart[] {
  const trimmed = source.trim();
  if (!trimmed) return [{ text: fallback }];
  const parts = templateParts(trimmed);
  const [only] = parts;
  return parts.length === 1 && only && 'text' in only ? [{ value: trimmed, raw: trimmed }] : parts;
}

const t = (text: string): SentencePart => ({ text });
const v = (value: string, raw = value): SentencePart => ({ value, raw });

const CHANNEL_VERBS: Readonly<Record<string, string>> = {
  conversation: 'Replies in the conversation',
  whatsapp: 'Sends a WhatsApp message to ',
  sms: 'Texts ',
  email: 'Emails ',
  webchat: 'Replies in web chat',
  teams: 'Posts in Teams',
};

const TRIGGER_SENTENCES: Readonly<Record<string, string>> = {
  contract: 'When an agent or app calls ',
  event: 'When the event happens: ',
  webhook: 'When a request arrives at ',
  schedule: 'On a schedule: ',
  flow: 'When another flow runs this one',
};

const ROLE_WORDS: Readonly<Record<string, string>> = {
  approver: 'an approver',
  admin: 'an admin',
  owner: 'an owner',
};

const OP_WORDS: Readonly<Record<string, string>> = { eq: 'is', neq: 'is not', in: 'is one of' };

function quoted(text: string, max = 80): SentencePart[] {
  const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return [t('“'), ...templateParts(clipped), t('”')];
}

function flowName(node: BuilderNode, context: BuilderContext): string {
  const id = str(node.cfg.flowId);
  return context.catalog?.flows?.find((f) => f.id === id)?.name ?? '';
}

/** The sentence for a step; empty when the type has nothing to say. */
export function plainSentence(node: BuilderNode, context: BuilderContext): SentencePart[] {
  const cfg = node.cfg;
  switch (node.type) {
    case 'trigger': {
      const kind = str(cfg.kind);
      if (kind === 'flow') return [t(TRIGGER_SENTENCES.flow ?? '')];
      if (kind === 'schedule') {
        const cron = str(cfg.cron);
        return cron ? [t('On a schedule '), v(cron)] : [t('On a schedule')];
      }
      const name = str(cfg.name);
      const lead = TRIGGER_SENTENCES[kind] ?? 'When ';
      return name ? [t(lead), v(name)] : [t('Choose what starts this flow')];
    }
    case 'message': {
      const channel = str(cfg.channel);
      const verb = CHANNEL_VERBS[channel] ?? 'Sends a message';
      const template = str(cfg.template);
      const to = str(cfg.to);
      const head: SentencePart[] = verb.endsWith(' ')
        ? [t(verb), ...settingParts(to, 'someone'), t(': ')]
        : [t(`${verb}: `)];
      return template ? [...head, ...quoted(template)] : [...head, t('no message yet')];
    }
    case 'record': {
      const op = (RECORD_OP_LABELS[str(cfg.op)] ?? 'Use').toLowerCase();
      const object = str(cfg.object).replace(/_/g, ' ') || 'record';
      const system = RECORD_SYSTEMS.find((s) => s.value === str(cfg.connector))?.label;
      const verb = `${op[0]?.toUpperCase()}${op.slice(1)}s`;
      const article = op === 'get' ? 'a' : /^[aeiou]/i.test(object) ? 'an' : 'a';
      return [t(`${verb} ${article} ${object}`), ...(system ? [t(' in '), v(system)] : [])];
    }
    case 'http': {
      const url = str(cfg.url);
      let host = '';
      try {
        host = url ? new URL(url.replace(TEMPLATE, 'x')).host : '';
      } catch {
        host = '';
      }
      return host ? [t('Calls '), v(host, url)] : [t('Calls a web address')];
    }
    case 'code':
      return [t('Runs custom code')];
    case 'agent': {
      const agent = context.agents.find((a) => a.id === cfg.agentId)?.name;
      const decisions = list(cfg.decisions);
      const asks: SentencePart[] = agent ? [t('Asks '), v(agent)] : [t('Choose an agent')];
      if (!agent || decisions.length === 0) return asks;
      const choices =
        decisions.length === 1
          ? decisions[0]
          : `${decisions.slice(0, -1).join(', ')} or ${decisions.at(-1)}`;
      return [...asks, t(` to choose ${choices}`)];
    }
    case 'knowledge': {
      const n = list(cfg.sourceIds).length;
      return n === 0
        ? [t('Choose what to look up')]
        : [t(`Looks up ${n === 1 ? 'one knowledge source' : `${n} knowledge sources`}`)];
    }
    case 'condition': {
      const source = context.draft.nodes.find((n) => n.id === cfg.stepNodeId)?.name;
      const field = str(cfg.field);
      if (!source || !field) return [t('Choose what to check')];
      const value = Array.isArray(cfg.value) ? list(cfg.value).join(', ') : str(cfg.value);
      return [
        t('If '),
        v(valueLabel(field), `${source}.${field}`),
        t(` ${OP_WORDS[str(cfg.op)] ?? 'is'} `),
        ...(value ? [v(value)] : [t('empty')]),
      ];
    }
    case 'delay':
      return [t(`Waits ${humanDuration(str(cfg.duration))}`)];
    case 'wait': {
      const event = str(cfg.event);
      const timeout = humanDuration(str(cfg.timeout));
      return event
        ? [t('Waits for '), v(event), t(`, up to ${timeout}`)]
        : [t(`Waits for a reply, up to ${timeout}`)];
    }
    case 'approval': {
      const who = ROLE_WORDS[str(cfg.role)] ?? 'someone';
      // D-314: name what the approver may change ("the amount and the email").
      const labels = (Array.isArray(cfg.fields) ? cfg.fields : [])
        .map((f) =>
          f && typeof f === 'object' ? str((f as Record<string, unknown>).label).trim() : '',
        )
        .filter((label) => label !== '')
        .map((label) => label.charAt(0).toLowerCase() + label.slice(1));
      const within = `within ${humanDuration(str(cfg.sla))}`;
      if (labels.length === 0) return [t(`Asks ${who} to approve, ${within}`)];
      const list =
        labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
      return [t(`Asks ${who} to check ${list} and approve, ${within}`)];
    }
    case 'emit': {
      const event = str(cfg.event);
      return event ? [t('Announces '), v(event)] : [t('Choose an event to announce')];
    }
    case 'mcp': {
      const contract = str(cfg.contract);
      const tool = context.catalog?.mcpTools?.find((m) => m.contract === contract);
      return contract ? [t('Uses '), v(tool?.title ?? contract, contract)] : [t('Choose a tool')];
    }
    case 'subflow': {
      const name = flowName(node, context);
      if (!name) return [t('Choose a flow to run')];
      return cfg.mode === 'detach'
        ? [t('Starts '), v(name), t(' and carries on')]
        : [t('Runs '), v(name), t(' and waits')];
    }
    case 'foreach': {
      const name = flowName(node, context);
      const items = str(cfg.items);
      if (!name) return [t('Choose a flow to run for each item')];
      return [t('Runs '), v(name), t(' for each '), ...settingParts(items, 'item').slice(0, 1)];
    }
    case 'handoff':
      return [t('Hands the conversation to a person')];
    case 'jev': {
      // D-309: the question in words (its instructions may hold values: shown as chips).
      const questions = jevStepQuestions(cfg);
      const [first] = questions;
      if (!first) return [t('Choose what to ask Jev')];
      if (questions.length > 1 || !first.instructions?.includes('{{')) {
        return [t(jevStepSummary(cfg))];
      }
      return [t('Asks Jev: '), ...templateParts(first.instructions)];
    }
    default:
      return [];
  }
}

/** Friendly names for branch ports, shown on the connection lines. */
const PORT_WORDS: Readonly<Record<string, string>> = {
  true: 'Yes',
  false: 'No',
  approved: 'Approved',
  rejected: 'Rejected',
  timeout: 'Timed out',
  error: 'Failed',
  // D-309: a Jev decision's ports.
  yes: 'Yes',
  no: 'No',
  other: 'Other',
};

export function portWord(port: string): string {
  // A Jev decision's option port shows the option's own name (`choice:refund` → refund).
  const option = choiceOfPort(port);
  if (option !== null) return option;
  return PORT_WORDS[port] ?? valueLabel(port);
}
