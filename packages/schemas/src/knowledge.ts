// Knowledge sources, uploads, chunking and embeddings (SPEC FR-50, FR-51, FR-54, §7.3
// `knowledge.ingest`, §10; D-12, D-22, D-23, D-121). Shared by the console (upload checks before
// sending), the knowledge service in core (the same checks again, authoritatively) and the
// ingestion worker (job payload, chunking targets, embedding defaults).

import { z } from 'zod';
import { typeIdString } from './event';
import { parseTemplate } from './flow-template';
import type { KnowledgeSyncView } from './knowledge-sync';
import { PROVIDER_LABELS } from './provider';

/** FR-51 source states, plus `connected` for live tools (D-22). */
export const KNOWLEDGE_SOURCE_STATUSES = ['indexing', 'indexed', 'failed', 'connected'] as const;
export type KnowledgeSourceStatus = (typeof KNOWLEDGE_SOURCE_STATUSES)[number];

/** FR-50 kinds: uploads, plug-ins (SharePoint, D-250) and live tools (created by the seed, D-22). */
export const KNOWLEDGE_SOURCE_KINDS = ['upload', 'plugin', 'live'] as const;
export type KnowledgeSourceKind = (typeof KNOWLEDGE_SOURCE_KINDS)[number];

/** One uploaded file's progress through `knowledge.ingest`. */
export const KNOWLEDGE_DOCUMENT_STATUSES = ['queued', 'indexing', 'indexed', 'failed'] as const;
export type KnowledgeDocumentStatus = (typeof KNOWLEDGE_DOCUMENT_STATUSES)[number];

/** The upload types of FR-50, by file extension (lower case, with the dot). */
export const KNOWLEDGE_MEDIA_TYPES = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;
export type KnowledgeMediaType = (typeof KNOWLEDGE_MEDIA_TYPES)[keyof typeof KNOWLEDGE_MEDIA_TYPES];

/** `accept` for the file input. */
export const KNOWLEDGE_UPLOAD_ACCEPT = '.txt,.md,.markdown,.html,.htm,.pdf,.docx';

const MIB = 1024 * 1024;

/** Size and count limits (D-121). The console checks them first; the service enforces them. */
export const KNOWLEDGE_LIMITS = {
  /** One file. */
  maxFileBytes: 10 * MIB,
  /** Files in one "Add source". */
  maxFiles: 10,
  /** All files of one "Add source" together (the server action body limit is just above). */
  maxUploadBytes: 20 * MIB,
  /** Stored originals of a workspace's sources together. */
  maxWorkspaceBytes: 500 * MIB,
  /** Sources of a workspace that are not removed. */
  maxSources: 200,
  /** File names (the document title is the name without its extension). */
  maxFileNameLength: 200,
  /** Source names. */
  nameMin: 1,
  nameMax: 120,
  /** Extracted text kept per document; anything longer fails the document. */
  maxExtractedChars: 2_000_000,
  /** Chunks per document. */
  maxChunksPerDocument: 4_000,
} as const;

/** FR-51 chunking targets: 500 tokens, 60 overlap, split on headings first. */
export const CHUNKING = { targetTokens: 500, overlapTokens: 60 } as const;

/** `knowledge_chunks.embedding` is vector(1536); shorter vectors are zero-padded (D-121). */
export const KNOWLEDGE_VECTOR_DIMENSIONS = 1536;

/** Embedding inputs per provider call. */
export const EMBEDDING_BATCH_SIZE = 64;

/**
 * D-318: Weir's own embedding model, served by the internal `embeddings` container. Needs no
 * provider key; available when `WEIR_EMBEDDINGS_URL` is set.
 */
export const BUILT_IN_EMBEDDING_PROVIDER = 'local';
export const BUILT_IN_EMBEDDING_LABEL = 'Weir (built in)';

/**
 * Providers that offer embeddings, in the order the automatic choice tries them (D-121). D-318
 * puts the built-in model first: no key, nothing leaves Weir's servers and it costs nothing.
 */
export const EMBEDDING_PROVIDERS = [
  BUILT_IN_EMBEDDING_PROVIDER,
  'openai',
  'azure',
  'google',
  'mistral',
] as const;
export type EmbeddingProviderId = (typeof EMBEDDING_PROVIDERS)[number];

/** Embedding models per provider (D-118). Azure names a deployment of the same model. */
export const EMBEDDING_MODELS: Readonly<
  Record<EmbeddingProviderId, readonly { model: string; dimensions: number }[]>
> = {
  // D-318: intfloat/multilingual-e5-small (MIT), 384 dimensions, English and Danish.
  local: [{ model: 'multilingual-e5-small', dimensions: 384 }],
  openai: [{ model: 'text-embedding-3-small', dimensions: 1536 }],
  azure: [{ model: 'text-embedding-3-small', dimensions: 1536 }],
  google: [{ model: 'gemini-embedding-001', dimensions: 1536 }],
  mistral: [{ model: 'mistral-embed', dimensions: 1024 }],
};

export const isEmbeddingProvider = (value: string): value is EmbeddingProviderId =>
  (EMBEDDING_PROVIDERS as readonly string[]).includes(value);

/** How an embedding provider is named in the console. */
export function embeddingProviderLabel(provider: EmbeddingProviderId): string {
  return provider === BUILT_IN_EMBEDDING_PROVIDER
    ? BUILT_IN_EMBEDDING_LABEL
    : PROVIDER_LABELS[provider];
}

/** The output dimensions of an embedding model, or null when it is not in the catalogue. */
export function embeddingDimensions(provider: string, model: string): number | null {
  if (!isEmbeddingProvider(provider)) return null;
  return EMBEDDING_MODELS[provider].find((m) => m.model === model)?.dimensions ?? null;
}

/** How chunks record their model: `provider/model` (retrieval embeds queries with the same). */
export const embeddingModelKey = (provider: EmbeddingProviderId, model: string) =>
  `${provider}/${model}`;

/** Splits a chunk's `provider/model` key; null when it names no known embedding provider. */
export function parseEmbeddingModelKey(
  modelKey: string,
): { provider: EmbeddingProviderId; model: string } | null {
  const slash = modelKey.indexOf('/');
  const provider = modelKey.slice(0, slash);
  const model = modelKey.slice(slash + 1);
  if (slash <= 0 || !isEmbeddingProvider(provider) || model.length === 0) return null;
  return { provider, model };
}

/** The organisation's embedding model (D-121): both null means "automatic". */
export const embeddingSettingSchema = z
  .strictObject({
    provider: z.enum(EMBEDDING_PROVIDERS).nullable(),
    model: z.string().min(1).max(100).nullable(),
  })
  .superRefine((value, ctx) => {
    if ((value.provider === null) !== (value.model === null)) {
      ctx.addIssue({ code: 'custom', path: ['model'], message: 'Choose a provider and a model.' });
      return;
    }
    if (
      value.provider !== null &&
      embeddingDimensions(value.provider, value.model ?? '') === null
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['model'],
        message: `${embeddingProviderLabel(value.provider)} has no embedding model of that name.`,
      });
    }
  });
export type EmbeddingSetting = z.output<typeof embeddingSettingSchema>;

/** The effective embedding model: the setting, or the automatic choice, or none. */
export interface EmbeddingChoice {
  provider: EmbeddingProviderId;
  model: string;
  dimensions: number;
  /** True when the organisation has not chosen and the first connected provider was taken. */
  automatic: boolean;
}

/**
 * The embedding model to use (D-121): the organisation's setting when its provider is connected;
 * with no setting, the first connected provider in EMBEDDING_PROVIDERS order with its default
 * model. Null when nothing usable is connected. `connected` includes the built-in provider when
 * it is configured (D-318).
 */
export function chooseEmbeddingModel(
  setting: EmbeddingSetting | null,
  connected: ReadonlySet<string>,
): EmbeddingChoice | null {
  if (setting?.provider && setting.model) {
    const dimensions = embeddingDimensions(setting.provider, setting.model);
    if (dimensions === null || !connected.has(setting.provider)) return null;
    return {
      provider: setting.provider,
      model: setting.model,
      dimensions,
      automatic: false,
    };
  }
  for (const provider of EMBEDDING_PROVIDERS) {
    const first = EMBEDDING_MODELS[provider][0];
    if (connected.has(provider) && first) {
      return { provider, model: first.model, dimensions: first.dimensions, automatic: true };
    }
  }
  return null;
}

/** `knowledge.ingest` payload (SPEC §7.3 plus `generation`, D-121): one document of one index pass. */
export const knowledgeIngestJobSchema = z.strictObject({
  sourceId: typeIdString('ks'),
  documentId: typeIdString('kdoc'),
  /** The source's index generation the job belongs to; stale jobs (re-indexed since) do nothing. */
  generation: z.number().int().min(1),
});
export type KnowledgeIngestJob = z.infer<typeof knowledgeIngestJobSchema>;

/** Why a document failed, as stored (fixed codes: no file content or provider text). */
export const KNOWLEDGE_DOCUMENT_ERRORS = [
  'unreadable',
  'empty',
  'too_long',
  // ADR 0011: reading it went over the time or memory limit.
  'too_complex',
  'no_embedding_provider',
  'embedding_failed',
  'embedding_key_refused',
  'embedding_over_limit',
  // D-250, D-251: a plug-in file the connection could not read, or one larger than 10 MB.
  'no_access',
  'too_large',
] as const;
export type KnowledgeDocumentError = (typeof KNOWLEDGE_DOCUMENT_ERRORS)[number];

/** Console copy (agents-pages §6, D-121). British English, sentence case, no em dashes. */
export const KNOWLEDGE_COPY = {
  title: 'Knowledge',
  description:
    'Documents and live sources agents can read. Built-in retrieval on your own index, plus plug-ins for systems you already use.',
  emptyTitle: 'No knowledge yet',
  emptyText:
    'Upload policies and handbooks, or connect SharePoint, Google Drive, Confluence or a database.',
  addSource: 'Add source',
  dialogTitle: 'Add a knowledge source',
  nameLabel: 'Source name',
  namePlaceholder: 'e.g. Late check-out policy',
  filesLabel: 'Files',
  filesHint:
    'Text, Markdown, HTML, PDF or Word files, up to 10 files and 10 MB each. Scanned PDFs without a text layer cannot be read.',
  noFiles: 'Choose at least one file.',
  nameRequired: 'Enter a source name.',
  nameTooLong: `Use at most ${KNOWLEDGE_LIMITS.nameMax} characters.`,
  nameTaken: 'A source with this name already exists in this workspace.',
  tooManyFiles: `Choose at most ${KNOWLEDGE_LIMITS.maxFiles} files.`,
  uploadTooLarge: 'These files are more than 20 MB together. Add them as two sources.',
  workspaceFull:
    'This workspace has reached its 500 MB of uploaded knowledge. Remove a source to make room.',
  tooManySources: `A workspace can have up to ${KNOWLEDGE_LIMITS.maxSources} sources.`,
  notFound: 'This knowledge source no longer exists.',
  notUpload: 'Only uploaded and SharePoint sources can be re-indexed.',
  added: 'Source added',
  addedDetail: 'Indexing has started.',
  reindexing: 'Re-indexing',
  indexingComplete: 'Indexing complete',
  indexingFailed: 'Indexing failed',
  removed: 'Source removed',
  removeUsed: (agents: string) =>
    `${agents} will lose access to it. Past decisions keep their recorded chunks on the ledger.`,
  removeUnused: 'The index is deleted. This cannot be undone.',
  testConnection: 'Test connection',
  connectionHealthy: 'Connection healthy',
  connectionHealthyDetail: (plugin: string, object: string) =>
    `${plugin} is ready for ${object} lookups.`,
  connectionFailed: 'Connection failed',
  notLive: 'Only live sources can test a connection.',
  liveUnknownConnector: 'This source names a connector that is not available.',
  liveUnknownObject: 'The connector does not offer this kind of record.',
  liveBadKey: 'The lookup key is not a valid template.',
  needsReindex: 'Re-index needed',
  needsReindexHint:
    'Indexed with a different embedding model from the current one. Re-index to search it with one model.',
  needsReindexKeywordHint: 'Indexed for keyword search only. Re-index to search it by meaning too.',
  keywordOnly: 'Keyword search',
  keywordOnlyHint:
    'Searched by words only. Connect OpenAI, Azure OpenAI, Google Gemini or Mistral, then re-index, to search it by meaning too.',
  noEmbeddingProvider:
    'Knowledge is searched by words only. Connect OpenAI, Azure OpenAI, Google Gemini or Mistral in Settings > Model providers to search it by meaning too.',
  keyRefusedTitle: (provider: string | null) =>
    `${provider ?? 'The embedding provider'} refused the API key`,
  keyRefusedText:
    'Documents cannot be embedded until the key is fixed. Check it in Settings, Providers, then re-index the sources that failed.',
  documentErrors: {
    unreadable: 'This file could not be read.',
    empty: 'No text was found in this file.',
    too_long: 'This file has more text than one document can hold. Split it into smaller files.',
    too_complex:
      'This file takes too much time or memory to read. Split it into smaller files, or save it again in a simpler format.',
    no_embedding_provider: 'No model provider with embeddings is connected.',
    embedding_failed: 'The embedding provider did not answer. Re-index to try again.',
    embedding_key_refused:
      'The embedding provider refused the API key. Check it in Settings, Providers, then re-index.',
    embedding_over_limit:
      'The embedding provider says the account is over its limit. Raise the limit with the provider, then re-index.',
    no_access: 'The app could not read this file, so agents never see it.',
    too_large: 'This file is larger than 10 MB, so it was not synced.',
  } satisfies Record<KnowledgeDocumentError, string>,
} as const;

/** Why an upload was refused before storage. */
export type UploadRejection =
  'unsupported_type' | 'type_mismatch' | 'empty' | 'too_large' | 'not_text' | 'bad_name';

export const UPLOAD_REJECTION_COPY: Readonly<Record<UploadRejection, (file: string) => string>> = {
  unsupported_type: (file) =>
    `${file} is not a supported file type. Use txt, md, html, pdf or docx.`,
  type_mismatch: (file) => `${file} does not match its file type.`,
  empty: (file) => `${file} is empty.`,
  too_large: (file) => `${file} is larger than 10 MB.`,
  not_text: (file) => `${file} is not readable text (use UTF-8).`,
  bad_name: () => 'A file name is too long or not valid.',
};

/** The lower-case extension of a file name, with the dot, or ''. */
export function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? '' : fileName.slice(dot).toLowerCase();
}

/** The document title for a file: its name without the extension. */
export function documentTitle(fileName: string): string {
  const ext = fileExtension(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  return base.trim() || fileName;
}

const startsWith = (bytes: Uint8Array, signature: readonly number[]) =>
  signature.every((byte, i) => bytes[i] === byte);

/** `%PDF-` */
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;
/** ZIP local file header `PK\x03\x04` (docx is a ZIP package). */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
// File names: printable, no path separators or control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const BAD_NAME = /[\u0000-\u001f\u007f/\\]/;

/**
 * The media type of an upload, from its extension, checked against its bytes (D-121): PDF and
 * docx by signature, text types must be UTF-8 without NUL bytes. The browser's MIME type is
 * ignored because it is client-controlled.
 */
export function detectUploadType(
  fileName: string,
  bytes: Uint8Array,
): { ok: true; mediaType: KnowledgeMediaType } | { ok: false; reason: UploadRejection } {
  if (
    fileName.length === 0 ||
    fileName.length > KNOWLEDGE_LIMITS.maxFileNameLength ||
    BAD_NAME.test(fileName)
  ) {
    return { ok: false, reason: 'bad_name' };
  }
  const ext = fileExtension(fileName);
  const mediaType = (KNOWLEDGE_MEDIA_TYPES as Record<string, KnowledgeMediaType>)[ext];
  if (!mediaType) return { ok: false, reason: 'unsupported_type' };
  if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
  if (bytes.byteLength > KNOWLEDGE_LIMITS.maxFileBytes) return { ok: false, reason: 'too_large' };
  if (mediaType === 'application/pdf') {
    return startsWith(bytes, PDF_MAGIC)
      ? { ok: true, mediaType }
      : { ok: false, reason: 'type_mismatch' };
  }
  if (mediaType === KNOWLEDGE_MEDIA_TYPES['.docx']) {
    return startsWith(bytes, ZIP_MAGIC)
      ? { ok: true, mediaType }
      : { ok: false, reason: 'type_mismatch' };
  }
  if (startsWith(bytes, PDF_MAGIC) || startsWith(bytes, ZIP_MAGIC) || bytes.includes(0)) {
    return { ok: false, reason: 'not_text' };
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'not_text' };
  }
  return { ok: true, mediaType };
}

/** Source name rules (also enforced by a check constraint). */
export const knowledgeSourceNameSchema = z
  .string()
  .trim()
  .min(KNOWLEDGE_LIMITS.nameMin, KNOWLEDGE_COPY.nameRequired)
  .max(KNOWLEDGE_LIMITS.nameMax, KNOWLEDGE_COPY.nameTooLong);

/** An agent that reads a source ("Used by", the removal warning). */
export interface KnowledgeAgentRef {
  id: string;
  name: string;
}

/** One file of a source, for the source's document list. */
export interface KnowledgeDocumentRow {
  id: string;
  title: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  status: KnowledgeDocumentStatus;
  error: KnowledgeDocumentError | null;
  chunkCount: number;
}

/** One row of the Knowledge sources table (agents-pages §6). */
export interface KnowledgeSourceRow {
  id: string;
  name: string;
  kind: KnowledgeSourceKind;
  plugin: string | null;
  status: KnowledgeSourceStatus;
  /** 0 to 100 while indexing. */
  progress: number;
  docCount: number;
  chunkCount: number;
  /** Documents that failed in the last index pass. */
  failedCount: number;
  /** `provider/model` of most of the chunks, null before the first index. */
  embeddingModel: string | null;
  /**
   * The chunks are of several embedding models, or not of the model indexing would use now:
   * a re-index puts the source on one model (D-128). False while indexing.
   */
  needsReindex: boolean;
  /**
   * Every chunk was indexed with no embedding provider, so the source is searched by words only
   * (D-207). A re-index once a provider with embeddings is connected adds the vectors.
   */
  keywordOnly: boolean;
  usedBy: KnowledgeAgentRef[];
  /** Last index finished, else creation. ISO 8601. */
  updatedAt: string;
  documents: KnowledgeDocumentRow[];
  /** A plug-in source's sync: connection, status and last sync (D-250); null for the others. */
  sync: KnowledgeSyncView | null;
}

/** The Knowledge page's embedding card. */
export interface KnowledgeEmbeddingView {
  setting: EmbeddingSetting | null;
  /** What indexing would use now. */
  effective: EmbeddingChoice | null;
  /** Connected providers that offer embeddings. */
  available: EmbeddingProviderId[];
}

/**
 * The v1 record connectors a live source can read (D-17, D-22, D-190): the engine's connector
 * registry implements them in process (packages/engine/src/connectors; its test keeps the two in
 * step). The console's "Test connection" checks a live source against this list.
 */
export const LIVE_RECORD_CONNECTORS = {
  pms: { label: 'PMS', objects: ['reservation', 'occupancy'] },
  work_orders: { label: 'Work orders', objects: ['work_order'] },
} as const satisfies Record<string, { label: string; objects: readonly string[] }>;

export type LiveSourceCheck =
  | { ok: true; connector: keyof typeof LIVE_RECORD_CONNECTORS; object: string }
  | { ok: false; reason: string };

/**
 * "Test connection" for a live source (D-190): the connector is one of the v1 connectors, it
 * offers the configured record, and the lookup key is a valid template. Never reads a record.
 */
export function checkLiveSourceConfig(config: unknown): LiveSourceCheck {
  const record =
    typeof config === 'object' && config !== null ? (config as Record<string, unknown>) : {};
  const { connector, object, key } = record;
  if (typeof connector !== 'string' || !Object.hasOwn(LIVE_RECORD_CONNECTORS, connector)) {
    return { ok: false, reason: KNOWLEDGE_COPY.liveUnknownConnector };
  }
  const id = connector as keyof typeof LIVE_RECORD_CONNECTORS;
  const objects: readonly string[] = LIVE_RECORD_CONNECTORS[id].objects;
  if (typeof object !== 'string' || !objects.includes(object)) {
    return { ok: false, reason: KNOWLEDGE_COPY.liveUnknownObject };
  }
  if (typeof key !== 'string' || key.trim() === '' || !parseTemplate(key).ok) {
    return { ok: false, reason: KNOWLEDGE_COPY.liveBadKey };
  }
  return { ok: true, connector: id, object };
}
