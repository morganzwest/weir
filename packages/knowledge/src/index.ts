// Knowledge ingestion (SPEC FR-50, FR-51, D-121): extraction of uploads, cleaning, the chunker,
// embeddings through the provider adapters and the `knowledge.ingest` job; hybrid retrieval
// (FR-52, T3.7, D-122), also exported alone as `@weir/knowledge/retrieve`.
export { type ChunkOptions, chunkText, type TextChunk } from './chunk';
export { cleanText } from './clean';
export {
  adapterEmbedder,
  type EmbedAllResult,
  type Embedder,
  EmbeddingShapeError,
  embedAll,
  padVector,
} from './embed';
export { ExtractionError, extractDocumentText } from './extract';
export {
  INDEXER_ACTOR,
  type IngestAttempt,
  type IngestDeps,
  type IngestOutcome,
  ingestDocument,
  type SourceSettled,
} from './ingest';
export {
  builtInEmbeddingsUrl,
  LOCAL_EMBEDDING_BATCH,
  LOCAL_EMBEDDING_CHOICE,
  LocalEmbeddingError,
  type LocalEmbeddingRole,
  localEmbed,
  localEmbedder,
  localQueryVector,
} from './local';
export {
  createDocumentReader,
  type DocumentChunks,
  type DocumentInput,
  type DocumentReader,
  readDocument,
} from './read';
export {
  fuseRanks,
  type QueryEmbedder,
  queryTerms,
  type RetrieveInput,
  retrieve,
  tsQueryText,
} from './retrieve';
export { estimateTokens } from './tokens';
