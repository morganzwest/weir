import { describe, expect, it } from 'vitest';
import {
  actorNoun,
  formatRunDuration,
  isActiveRunStatus,
  RUN_COPY,
  RUN_SUMMARY,
  runVersionLabel,
} from './runs';

describe('run lifecycle copy (FR-70..77, D-95, D-104)', () => {
  it('formats durations from milliseconds to days', () => {
    expect(formatRunDuration(850)).toBe('850 ms');
    expect(formatRunDuration(12_400)).toBe('12 s');
    expect(formatRunDuration(4 * 60_000 + 12_000)).toBe('4 min 12 s');
    expect(formatRunDuration(5 * 60_000)).toBe('5 min');
    expect(formatRunDuration(3 * 3_600_000 + 5 * 60_000)).toBe('3 h 5 min');
    expect(formatRunDuration(2 * 86_400_000 + 4 * 3_600_000)).toBe('2 d 4 h');
    expect(formatRunDuration(-5)).toBe('0 ms');
  });

  it('labels pinned versions and draft test runs', () => {
    expect(runVersionLabel(3, null)).toBe('v3');
    expect(runVersionLabel(null, 4)).toBe('Draft (rev 4)');
    expect(runVersionLabel(null, null)).toBe('Draft');
  });

  it('names actors by kind only', () => {
    expect(actorNoun('human')).toBe('a person');
    expect(actorNoun('api')).toBe('an API key');
    expect(actorNoun('anything')).toBe('the system');
    expect(RUN_COPY.cancelled('human')).toBe('Cancelled by a person');
    expect(RUN_COPY.log.manualRetry('human', 1)).toBe(
      'Manual retry by a person; 1 earlier step memoised',
    );
    expect(RUN_COPY.timedOut(30)).toBe('Run timed out after 30 min');
  });

  it('writes summaries without errors or people', () => {
    expect(RUN_SUMMARY.started('Early check-in', 'v2', 'guest.checkin.early_request')).toBe(
      'Early check-in v2 started by guest.checkin.early_request',
    );
    expect(RUN_SUMMARY.finished('Early check-in', 'completed', 4_000)).toBe(
      'Early check-in completed in 4 s',
    );
    expect(RUN_SUMMARY.finished('Early check-in', 'cancelled', null)).toBe(
      'Early check-in cancelled',
    );
    expect(RUN_SUMMARY.stepFailed('Refund', 1)).toBe('Refund failed after 1 attempt');
    expect(RUN_SUMMARY.stepFailed('Refund', 4)).toBe('Refund failed after 4 attempts');
    expect(RUN_SUMMARY.stepRetry('Refund', 2)).toBe('Refund attempt 2 failed, retrying');
  });

  it('knows which statuses are active', () => {
    expect(['queued', 'running', 'waiting'].every(isActiveRunStatus)).toBe(true);
    expect(['completed', 'failed', 'rejected', 'cancelled'].some(isActiveRunStatus)).toBe(false);
  });
});
