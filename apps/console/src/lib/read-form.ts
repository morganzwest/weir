// Reading a posted form with a limit on its size.

/**
 * The form in `request`, or null if it has more than `maxBytes` or cannot be read. The bytes are
 * counted as they arrive, so at most `maxBytes` and one chunk are kept, whatever the headers say.
 */
export async function readForm(request: Request, maxBytes: number): Promise<FormData | null> {
  if (Number(request.headers.get('content-length')) > maxBytes) return null;
  if (!request.body) return null;
  try {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const headers = { 'content-type': request.headers.get('content-type') ?? '' };
    return await new Response(Buffer.concat(chunks), { headers }).formData();
  } catch {
    return null;
  }
}
