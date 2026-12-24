// PII masking for agent turns and steps (SPEC FR-45, SEC-09, D-123, D-268). The masker and its
// free-text detector live in @weir/schemas since D-232, so the console's "How this sounds"
// preview masks exactly as turns do; the engine keeps importing it from here.

export { createPiiMasker, type PiiMasker } from '@weir/schemas';
