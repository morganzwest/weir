'use client';

// Copies text and says so, with one failure message across the activity pages (Events, Runs).

import { toast } from '@weir/ui';

const COPY_FAILED = {
  title: 'Could not copy',
  description: 'Your browser blocked access to the clipboard.',
} as const;

export async function copyText(text: string, done: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
    return true;
  } catch {
    toast.error(COPY_FAILED.title, { description: COPY_FAILED.description });
    return false;
  }
}
