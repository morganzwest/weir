// Inline error under a form field (CONVENTIONS §9): icon and message, linked by aria-describedby.

import { CircleX } from 'lucide-react';
import type { ReactNode } from 'react';

export function FieldError({ id, message }: { id: string; message: ReactNode | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}
