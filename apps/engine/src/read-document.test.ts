import { createDocumentReader } from '@weir/knowledge';
import { expect, it } from 'vitest';

it('reads a document in its own process', { timeout: 120_000 }, async () => {
  const read = createDocumentReader({
    entry: new URL('./read-document.ts', import.meta.url),
    execArgv: ['--import', 'tsx'],
  });
  const document = {
    title: 'House rules',
    mediaType: 'text/markdown' as const,
    content: new TextEncoder().encode('# Quiet hours\n\n22:00 to 08:00.'),
  };
  expect(await read(document, new AbortController().signal)).toEqual({
    textChars: 30,
    chunks: [{ ordinal: 0, title: 'Quiet hours', text: '22:00 to 08:00.', tokens: 4 }],
  });
});
