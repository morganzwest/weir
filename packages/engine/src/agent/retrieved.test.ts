import { agentTurnRetrievedSchema, RETRIEVED_TEXT_MAX, type RetrievedChunk } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { retrievedChunk } from './retrieved';

const chunk: RetrievedChunk = {
  id: 'chk_01h455vb4pex5vsknk084sn02q',
  sourceId: 'ks_01h455vb4pex5vsknk084sn02q',
  sourceName: 'Arvel out-of-hours guest answers',
  documentId: 'kd_01h455vb4pex5vsknk084sn02q',
  documentTitle: 'Out-of-hours answers',
  title: 'Wifi not working',
  text: '  Call Sofie on 07700 900123 to reset the router.  ',
  score: 1.2,
  vectorRank: null,
  textRank: 1,
};

const masker = { mask: (text: string) => text.replace(/\d{5} \d{6}/g, '[phone]') };

describe('retrievedChunk (D-317)', () => {
  it('keeps the masked text the model was given, the source and the document', () => {
    const record = retrievedChunk(chunk, masker);
    expect(record).toEqual({
      kind: 'chunk',
      chunkId: chunk.id,
      sourceId: chunk.sourceId,
      title: 'Wifi not working',
      score: 1,
      text: 'Call Sofie on [phone] to reset the router.',
      sourceName: 'Arvel out-of-hours guest answers',
      documentTitle: 'Out-of-hours answers',
    });
    expect(agentTurnRetrievedSchema.safeParse(record).success).toBe(true);
  });

  it('cuts long text to the limit', () => {
    const record = retrievedChunk({ ...chunk, text: 'a'.repeat(RETRIEVED_TEXT_MAX + 50) }, masker);
    expect(record.text).toHaveLength(RETRIEVED_TEXT_MAX);
    expect(agentTurnRetrievedSchema.safeParse(record).success).toBe(true);
  });
});
