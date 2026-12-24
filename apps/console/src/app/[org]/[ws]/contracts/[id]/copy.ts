'use client';

// Copies text and says so (prototype "Schema copied", "Tool definition copied").

import { toast } from '@weir/ui';

export async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch {
    toast.error('Could not copy', {
      description: 'Your browser blocked the clipboard. Select the text and copy it instead.',
    });
  }
}
