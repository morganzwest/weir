// Shared voices (D-230) and the "How this sounds" preview (D-232): limits, copy, service inputs and
// views. A voice is a named, workspace-wide reply style; agents pick one (or "Custom") and may set
// single settings for themselves. The services in @weir/core parse their inputs with these schemas;
// the Voices page, the Configuration tab and the voice editor reuse the copy.

import { z } from 'zod';
import { PROVIDER_SETTINGS_PHRASE, type ProviderId } from './provider';
import { type ReplyStyle, replyStyleSchema } from './reply-style';

export const VOICE_LIMITS = {
  nameMin: 3,
  nameMax: 60,
  /** Voices per workspace; the Voices page is not paged. */
  listMax: 100,
  /** Characters of a preview's sample guest message. */
  sampleMax: 1000,
  /** Most tokens a preview may write (the agent's own limit applies when lower). */
  previewMaxTokens: 1024,
} as const;

export const VOICE_COPY = {
  notFound: 'Voice not found.',
  nameShort: `Name needs at least ${VOICE_LIMITS.nameMin} characters.`,
  nameLong: `Names can be at most ${VOICE_LIMITS.nameMax} characters.`,
  nameTaken: 'A voice with this name already exists in the workspace.',
  tooMany: `A workspace can have at most ${VOICE_LIMITS.listMax} voices.`,
  changed: 'Someone changed this voice. Reload to see their changes.',
  /** An agent's voice that is not in its workspace. */
  unknown: 'Choose a voice from this workspace.',
  confirmName: (name: string) => `Type ${name} to confirm.`,
  deleteUnused: 'No agent uses this voice. Its settings stay in the audit ledger.',
  deleteUsed: (count: number, names: string) =>
    `Used by ${count} ${count === 1 ? 'agent' : 'agents'}: ${names}. They keep how they sound now as their own custom settings, and later changes to this voice will not reach them.`,
  viewOnly: 'You have view-only access.',
} as const;

const trimmed = (schema: z.ZodString) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim() : v), schema);

const voiceNameSchema = trimmed(
  z
    .string()
    .min(VOICE_LIMITS.nameMin, VOICE_COPY.nameShort)
    .max(VOICE_LIMITS.nameMax, VOICE_COPY.nameLong),
);

/** New voice (Agents > Voices). */
export const createVoiceSchema = z.strictObject({
  name: voiceNameSchema,
  style: replyStyleSchema,
});
export type CreateVoiceInput = z.input<typeof createVoiceSchema>;

/** The voice editor, saved with the `updated_at` the edit started from (as agents, D-120). */
export const updateVoiceSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(40),
  name: voiceNameSchema,
  style: replyStyleSchema,
});
export type UpdateVoiceInput = z.input<typeof updateVoiceSchema>;

/** Delete needs the voice's name typed: the voice cannot be brought back. */
export const deleteVoiceSchema = z.strictObject({ confirmName: z.string().max(200) });
export type DeleteVoiceInput = z.input<typeof deleteVoiceSchema>;

export interface VoiceAgentRef {
  id: string;
  name: string;
}

/** A voice with the agents that use it (not deleted), by name. */
export interface VoiceView {
  id: string;
  name: string;
  style: ReplyStyle;
  agents: VoiceAgentRef[];
  createdAt: string;
  updatedAt: string;
}

/** A voice in the Configuration tab's "Voice" select. */
export interface VoiceOption {
  id: string;
  name: string;
  style: ReplyStyle;
}

/** An agent the voice editor can write a preview with (its provider, model and budget). */
export interface VoicePreviewAgent {
  id: string;
  name: string;
  provider: ProviderId;
  model: string;
  status: 'active' | 'paused';
}

/** Agents > Voices. */
export interface VoicesPage {
  voices: VoiceView[];
  agents: VoicePreviewAgent[];
}

// ---------------------------------------------------------------------------------------------
// "How this sounds" (D-232)

/** The editable sample guest message's starting text. */
export const PREVIEW_SAMPLE_MESSAGE =
  'Hi, our flight lands late, around 11pm on Friday. Can we still check in that night, and is there anywhere nearby to get food?';

export const PREVIEW_COPY = {
  messageEmpty: 'Write a sample guest message.',
  messageLong: `Sample messages can be at most ${VOICE_LIMITS.sampleMax.toLocaleString('en-GB')} characters.`,
  budgetSpent: 'This agent has spent its daily budget. Previews start again at midnight.',
  noReply: 'The model wrote no reply. Try again, or change the sample message.',
  keyUnreadable: (provider: string) =>
    `The ${provider} key can't be opened. Ask an admin to enter it again in ${PROVIDER_SETTINGS_PHRASE}.`,
} as const;

/** What the preview writes with: the unsaved style and the sample guest message. */
export const replyPreviewSchema = z.strictObject({
  style: replyStyleSchema,
  message: trimmed(
    z
      .string()
      .min(1, PREVIEW_COPY.messageEmpty)
      .max(VOICE_LIMITS.sampleMax, PREVIEW_COPY.messageLong),
  ),
  /** With "Match the channel", which channel the sample comes from. Default chat. */
  writtenAs: z.enum(['chat', 'email']).optional(),
});
export type ReplyPreviewInput = z.input<typeof replyPreviewSchema>;

/** A written preview. Nothing of it is stored; only its usage counts against the agent's spend. */
export interface ReplyPreview {
  text: string;
  writtenAs: 'chat' | 'email';
  provider: ProviderId;
  model: string;
  tokens: number;
  /** Integer micro-pence (D-118). */
  costMicroPence: number;
}
