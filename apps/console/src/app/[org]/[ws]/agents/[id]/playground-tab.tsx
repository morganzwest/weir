'use client';

// The agent Playground (T3.10, SPEC FR-46, prototype agents-pages §2.3, D-124): chat with the agent
// as a sample guest on the real bus. Messages are published as `guest.message.received` from the
// web chat channel through the gateway; the log shows the message, the agent's retrieval and
// contract calls, its reply, approvals raised and runs that failed; "Behind the scenes" shows the
// conversation's causation trace. Live: ledger, event and run messages of the conversation's
// correlation refetch the log and the trace (coalesced to one refetch per animation frame). D-272,
// D-273: while a turn of the conversation runs, `replies` touches refetch the replies being
// written, shown as they grow until the log's reply replaces them. D-322: with a draft, "Version"
// chooses whether the agent replies as its live version or its draft (guests never get the draft).

import { useQueryClient } from '@tanstack/react-query';
import {
  AGENT_DRAFT_COPY,
  GUEST_SUBJECT_MAX_CHARS,
  PLAYGROUND_CHANNEL_LABELS,
  PLAYGROUND_CHANNELS,
  type PlaygroundChannel,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { Loader2, MessageSquare, Plus, Send } from 'lucide-react';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { sendPlaygroundMessageAction } from '../../../../../actions/playground';
import {
  LogItem,
  Typing,
  UserBubble,
  WritingBubble,
} from '../../../../../components/conversation/conversation-log';
import {
  conversationQueryKey,
  useConversationLog,
} from '../../../../../components/conversation/use-conversation-log';
import { CausationTracePanel } from '../../../../../components/trace/causation-trace-panel';
import {
  activeGuest,
  CUSTOM_GUEST,
  conversationStorageKey,
  DEFAULT_GUEST_CHOICE,
  guestLabel,
  guestStorageKey,
  PLAYGROUND_GUESTS,
  PLAYGROUND_SUGGESTIONS,
  parseGuestChoice,
  type StoredGuestChoice,
} from '../../../../../lib/playground/guests';
import type { TenantParams } from '../../../../../server/tenant-context';
import { AgentAvatar } from '../_components/agent-avatar';

const PAUSED_TITLE = 'Agent is paused';
const PAUSED_HINT = 'Activate it to test in the playground.';

export interface PlaygroundTabProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  agent: { id: string; name: string; status: 'active' | 'paused' };
  /** `events:send`: owners, admins and builders (SPEC §2.1). */
  canSend: boolean;
  /** D-322: the agent's draft, when it has one: the number it would be published as. */
  draft?: { nextVersion: number } | null;
}

/** A message shown at once while the send is on its way, until the log has it. */
interface PendingMessage {
  key: string;
  text: string;
}

function readSession(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    // Storage is optional (private windows): the Playground works without it.
  }
}

export function PlaygroundTab({
  params,
  base,
  workspaceId,
  timeZone,
  agent,
  canSend,
  draft = null,
}: PlaygroundTabProps) {
  const queryClient = useQueryClient();
  const inputId = useId();
  const selectId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const [choice, setChoice] = useState<StoredGuestChoice>(DEFAULT_GUEST_CHOICE);
  const [conversationId, setConversationId] = useState<string | null>(null);
  useEffect(() => {
    setChoice(parseGuestChoice(readSession(guestStorageKey(workspaceId))));
    setConversationId(readSession(conversationStorageKey(agent.id)));
  }, [workspaceId, agent.id]);
  const updateChoice = (next: StoredGuestChoice) => {
    setChoice(next);
    writeSession(guestStorageKey(workspaceId), JSON.stringify(next));
  };
  const guest = activeGuest(choice);

  // D-222: try the agent on another channel; an email carries a subject line.
  const [channel, setChannel] = useState<PlaygroundChannel>('webchat');
  const [subject, setSubject] = useState('');
  const channelId = useId();
  const subjectId = useId();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  // D-322: reply as the draft (only while the agent has one).
  const versionId = useId();
  const [useDraftChoice, setUseDraft] = useState(false);
  const useDraft = useDraftChoice && draft !== null;

  const { data, correlationId, items, writing, details } = useConversationLog(
    params,
    workspaceId,
    conversationId,
  );
  const logKey = conversationQueryKey(workspaceId, conversationId);
  const writtenChars = writing.reduce((n, d) => n + d.text.length, 0);
  const shownUserIds = useMemo(
    () => items.filter((i) => i.kind === 'user').map((i) => i.id),
    [items],
  );
  // Pending bubbles leave once the log has caught up with them.
  useEffect(() => {
    if (pending.length > 0 && shownUserIds.length > 0) {
      setPending((list) => list.filter((p) => !shownUserIds.includes(p.key)));
    }
  }, [shownUserIds, pending.length]);
  const typing = sending || pending.length > 0 || (data?.typing ?? false);

  // Auto-scroll to the newest message.
  const count = items.length + pending.length + writing.length + (typing ? 1 : 0);
  useEffect(() => {
    const el = logRef.current;
    if (el && count > 0) el.scrollTop = el.scrollHeight;
  }, [count]);
  // A reply growing keeps the end in view, unless the person scrolled up to read.
  const nearEnd = useRef(true);
  useEffect(() => {
    const el = logRef.current;
    if (el && writtenChars > 0 && nearEnd.current) el.scrollTop = el.scrollHeight;
  }, [writtenChars]);

  async function send(message: string) {
    const trimmed = message.trim();
    if (!trimmed || sending) return;
    if (agent.status !== 'active') {
      toast.error(PAUSED_TITLE, { description: PAUSED_HINT });
      return;
    }
    const clientMessageId = crypto.randomUUID();
    setSending(true);
    setPending((list) => [...list, { key: clientMessageId, text: trimmed }]);
    setText('');
    const result = await sendPlaygroundMessageAction(params, agent.id, {
      ...(conversationId ? { conversationId } : {}),
      clientMessageId,
      message: trimmed,
      guest,
      channel,
      ...(channel === 'email' && subject.trim() ? { subject: subject.trim() } : {}),
      ...(useDraft ? { useDraft: true } : {}),
    });
    setSending(false);
    if (!result.ok) {
      setPending((list) => list.filter((p) => p.key !== clientMessageId));
      setText(trimmed);
      if (result.code === 'conflict' && result.error === PAUSED_TITLE) {
        toast.error(PAUSED_TITLE, { description: PAUSED_HINT });
      } else {
        toast.error('Could not send the message', { description: result.error });
      }
      return;
    }
    const sent = result.value;
    // The pending bubble now waits for the event it became.
    setPending((list) =>
      list.map((p) => (p.key === clientMessageId ? { ...p, key: sent.event.id } : p)),
    );
    if (sent.conversationId !== conversationId) {
      setConversationId(sent.conversationId);
      writeSession(conversationStorageKey(agent.id), sent.conversationId);
    } else {
      void queryClient.invalidateQueries({ queryKey: logKey });
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void send(text);
  }

  function newConversation() {
    setConversationId(null);
    setPending([]);
    setText('');
    writeSession(conversationStorageKey(agent.id), null);
    inputRef.current?.focus();
  }

  const firstEventId = items.find((i) => i.kind === 'user')?.id ?? '';

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[1.3fr_1fr]">
      <div className="flex min-w-0 flex-col gap-3">
        <Card className="gap-0 py-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
            <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
              <AgentAvatar size="sm" />
              <span className="truncate font-semibold">{agent.name}</span>
              <span className="text-muted-foreground">· live on the real bus</span>
            </div>
            <Button variant="ghost" size="sm" onClick={newConversation}>
              <Plus aria-hidden="true" />
              New conversation
            </Button>
          </div>
          <div
            ref={logRef}
            role="log"
            aria-live="polite"
            aria-label="Conversation"
            data-testid="playground-log"
            className="flex h-[440px] flex-col gap-3 overflow-y-auto px-4 py-4"
            onScroll={(e) => {
              const el = e.currentTarget;
              nearEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
          >
            {items.length === 0 && pending.length === 0 && !typing ? (
              <div className="m-auto flex max-w-sm flex-col items-center gap-2 text-center text-[13px] text-muted-foreground">
                <MessageSquare aria-hidden="true" className="size-6" />
                <p>
                  Talk to {agent.name} as a guest. Ask for an early check-in, report a fault or ask
                  for a refund, and watch it trigger real processes.
                </p>
              </div>
            ) : null}
            {items.map((item) => (
              <LogItem
                key={item.id}
                item={item}
                base={base}
                timeZone={timeZone}
                detail={item.kind === 'user' || !item.turnId ? undefined : details.get(item.turnId)}
              />
            ))}
            {pending.map((p) => (
              <UserBubble key={p.key} text={p.text} />
            ))}
            {writing.map((d) => (
              <WritingBubble key={`${d.turnId}:reply`} text={d.text} />
            ))}
            {typing && writing.length === 0 ? <Typing /> : null}
          </div>
          <form onSubmit={onSubmit} className="flex items-center gap-2 border-t px-4 py-3">
            <Label htmlFor={inputId} className="sr-only">
              Message
            </Label>
            <Input
              id={inputId}
              ref={inputRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={`Message as ${guest.name}…`}
              aria-label="Message"
              autoComplete="off"
              maxLength={4000}
              disabled={!canSend}
            />
            <Button
              type="submit"
              size="icon"
              aria-label="Send"
              disabled={!canSend || sending || !text.trim()}
            >
              {sending ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Send aria-hidden="true" />
              )}
            </Button>
          </form>
        </Card>
        {canSend ? (
          <ul className="flex flex-wrap gap-2" aria-label="Suggestions">
            {PLAYGROUND_SUGGESTIONS.map((suggestion) => (
              <li key={suggestion}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-auto whitespace-normal rounded-full py-1 text-left text-[12.5px]"
                  disabled={sending}
                  onClick={() => {
                    setText(suggestion);
                    void send(suggestion);
                  }}
                >
                  {suggestion}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            Your role cannot send events, so you can watch conversations but not send messages.
          </p>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Acting as guest</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor={selectId} className="sr-only">
                Guest
              </Label>
              <Select
                value={choice.selected}
                onValueChange={(selected) => updateChoice({ ...choice, selected })}
              >
                <SelectTrigger id={selectId} size="sm" className="w-full" aria-label="Guest">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PLAYGROUND_GUESTS.map((g) => (
                    <SelectItem key={g.id} value={g.id}>
                      {guestLabel(g)}
                    </SelectItem>
                  ))}
                  <SelectItem value={CUSTOM_GUEST}>Custom guest</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {choice.selected === CUSTOM_GUEST ? (
              <CustomGuestFields
                value={choice.custom}
                onChange={(custom) => updateChoice({ ...choice, custom })}
              />
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor={channelId}>Channel</Label>
              <Select
                value={channel}
                onValueChange={(value) => setChannel(value as PlaygroundChannel)}
              >
                <SelectTrigger id={channelId} size="sm" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PLAYGROUND_CHANNELS.map((c) => (
                    <SelectItem key={c} value={c}>
                      {PLAYGROUND_CHANNEL_LABELS[c]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {draft ? (
              <div className="grid gap-1.5">
                <Label htmlFor={versionId}>Version</Label>
                <Select
                  value={useDraft ? 'draft' : 'live'}
                  onValueChange={(value) => setUseDraft(value === 'draft')}
                >
                  <SelectTrigger
                    id={versionId}
                    size="sm"
                    className="w-full"
                    aria-describedby={useDraft ? `${versionId}-hint` : undefined}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="live">{AGENT_DRAFT_COPY.playgroundLive}</SelectItem>
                    <SelectItem value="draft">
                      {AGENT_DRAFT_COPY.playgroundDraft} (v{draft.nextVersion})
                    </SelectItem>
                  </SelectContent>
                </Select>
                {useDraft ? (
                  <p id={`${versionId}-hint`} className="text-[12.5px] text-muted-foreground">
                    {AGENT_DRAFT_COPY.playgroundDraftHint}
                  </p>
                ) : null}
              </div>
            ) : null}
            {channel === 'email' ? (
              <div className="grid gap-1.5">
                <Label htmlFor={subjectId}>Subject</Label>
                <Input
                  id={subjectId}
                  value={subject}
                  maxLength={GUEST_SUBJECT_MAX_CHARS}
                  placeholder="Arrival on Friday"
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>
            ) : null}
            <p className="text-[12.5px] text-muted-foreground">
              Messages arrive as <code className="font-mono">guest.message.received</code> with the
              channel {PLAYGROUND_CHANNEL_LABELS[channel]}, so the agent replies as it would there.
              Approvals raised here wait for you in the inbox.
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Behind the scenes</CardTitle>
            <CardDescription>Every event, agent turn and run for this conversation</CardDescription>
            {/* The trace panel names the correlation, so it is not repeated here. */}
          </CardHeader>
          <CardContent>
            {correlationId ? (
              <CausationTracePanel
                params={params}
                workspaceId={workspaceId}
                base={base}
                correlationId={correlationId}
                timeZone={timeZone}
                highlightId={firstEventId}
              />
            ) : (
              <p className="text-[13px] text-muted-foreground">
                Send a message to see the chain: the inbound event, the agent’s turn, any contract
                it calls, the flows that run, and the reply coming back.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function CustomGuestFields({
  value,
  onChange,
}: {
  value: StoredGuestChoice['custom'];
  onChange: (value: StoredGuestChoice['custom']) => void;
}) {
  const nameId = useId();
  const reservationId = useId();
  const unitId = useId();
  return (
    <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
      <div className="grid gap-1">
        <Label htmlFor={nameId}>Name</Label>
        <Input
          id={nameId}
          value={value.name}
          maxLength={200}
          autoComplete="off"
          onChange={(e) => onChange({ ...value, name: e.target.value })}
        />
      </div>
      <div className="grid gap-1">
        <Label htmlFor={reservationId}>Reservation</Label>
        <Input
          id={reservationId}
          value={value.reservationId ?? ''}
          maxLength={100}
          autoComplete="off"
          onChange={(e) => onChange({ ...value, reservationId: e.target.value })}
        />
      </div>
      <div className="grid gap-1">
        <Label htmlFor={unitId}>Unit</Label>
        <Input
          id={unitId}
          value={value.unit ?? ''}
          maxLength={100}
          autoComplete="off"
          onChange={(e) => onChange({ ...value, unit: e.target.value })}
        />
      </div>
    </div>
  );
}
