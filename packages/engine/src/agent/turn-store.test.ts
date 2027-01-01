import type { AgentTurnId, Tx } from '@weir/db';
import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { saveDecision, TurnSaveError } from './turn-store';

describe('saving a turn (ADR 0008)', () => {
  it('fails without the words that were being saved: the queue keeps the error of a job', async () => {
    const refused = new DrizzleQueryError(
      'update "agent_turns" set "reply" = $1',
      ['Hello Amelia Hart'],
      Object.assign(new Error('Amelia Hart is not valid'), { code: '22P05' }),
    );
    const returning = async () => {
      throw refused;
    };
    const tx = {
      update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
    } as unknown as Tx;

    const error = await saveDecision(tx, 'turn_1' as AgentTurnId, 1, {
      reply: 'Hello Amelia Hart',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TurnSaveError);
    expect(error).toMatchObject({ message: 'The agent turn could not be saved (22P05).' });
    expect((error as Error).cause).toBeUndefined();
    expect((error as Error).stack).not.toContain('Amelia');
  });
});
