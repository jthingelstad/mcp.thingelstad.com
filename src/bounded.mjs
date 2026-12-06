// Reads a fetch response's body up to a limit and stops there: never buffers
// what a remote host chooses to send. Returns a Buffer, or null when the body
// is (or declares itself) larger than maxBytes.
export async function readBounded(response, maxBytes) {
  if (Number(response.headers?.get?.('content-length')) > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length > maxBytes ? null : buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
