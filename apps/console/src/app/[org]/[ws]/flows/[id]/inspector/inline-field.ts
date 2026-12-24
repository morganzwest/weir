// Inspector fields put the label beside the value once the inspector body (a size container) is at
// least 440 px wide, and above it when narrower (D-311). Shared by Field and TemplateField.

export const INLINE_FIELD =
  'flex min-w-0 flex-col gap-1.5 @min-[440px]:grid @min-[440px]:grid-cols-[minmax(0,140px)_minmax(0,1fr)] @min-[440px]:gap-x-3';
/** The label lines up with a one-line input (32 px tall). */
export const INLINE_LABEL = '@min-[440px]:min-h-8 @min-[440px]:items-center';
/** Hints and errors sit under the value, not under the label. */
export const INLINE_AFTER = '@min-[440px]:col-start-2';
