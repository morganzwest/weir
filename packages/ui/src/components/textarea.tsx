import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '../lib/utils';
import { fieldClasses } from './input';

const textareaVariants = cva(cn(fieldClasses, 'field-sizing-content min-h-16 py-2'), {
  variants: {
    variant: {
      default: '',
      /** JSON payloads and code (prototype `.textarea.code`). */
      code: 'font-mono text-[12.5px] leading-relaxed',
    },
  },
  defaultVariants: { variant: 'default' },
});

function Textarea({
  className,
  variant,
  ...props
}: React.ComponentProps<'textarea'> & VariantProps<typeof textareaVariants>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(textareaVariants({ variant }), className)}
      {...props}
    />
  );
}

export { Textarea, textareaVariants };
