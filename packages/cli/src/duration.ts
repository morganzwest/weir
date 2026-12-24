// Durations on the command line: `30s`, `5m`, `1h`, `2d` (a bare number is seconds).

import { usageError } from './errors';

const UNITS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Milliseconds for a duration such as `5m`. Throws a usage error for anything else. */
export function parseDuration(text: string, flag: string): number {
  const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(text.trim());
  if (!match) throw usageError(`${flag} takes a duration such as 30s, 5m, 1h or 2d.`);
  const value = Number(match[1]);
  return Math.round(value * (UNITS[match[2] || 's'] ?? 1_000));
}

/** A short human duration: `41 s`, `3 min`, `2 h`, `4 d`. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} d`;
}

/** `2 min ago`, `just now`, or `in 3 d` for a time in the future. */
export function relativeTime(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const diff = now.getTime() - at;
  if (Math.abs(diff) < 10_000) return 'just now';
  return diff > 0 ? `${formatDuration(diff)} ago` : `in ${formatDuration(-diff)}`;
}
