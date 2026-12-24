// What a turn records about a chunk it read (FR-52, D-123, D-317). Besides the reference and
// score, the turn keeps the text the model was given (masked exactly as in the prompt), the
// source's name and the document's title, so the conversation drawer can show what was read
// after the source is re-indexed, replaced or removed. Pure.

import { type AgentTurnRetrieved, RETRIEVED_TEXT_MAX, type RetrievedChunk } from '@weir/schemas';
import type { PiiMasker } from './pii-mask';

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** The turn's record of one retrieved chunk (D-317). */
export function retrievedChunk(
  chunk: RetrievedChunk,
  masker: Pick<PiiMasker, 'mask'>,
): Extract<AgentTurnRetrieved, { kind: 'chunk' }> {
  return {
    kind: 'chunk',
    chunkId: chunk.id,
    sourceId: chunk.sourceId,
    title: cut(chunk.title, 500),
    score: Math.min(1, Math.max(0, chunk.score)),
    text: cut(masker.mask(chunk.text.trim()), RETRIEVED_TEXT_MAX),
    sourceName: cut(chunk.sourceName, 200),
    documentTitle: cut(chunk.documentTitle, 500),
  };
}
