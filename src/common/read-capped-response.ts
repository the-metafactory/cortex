async function refuseOversizedBody(stream: Pick<ReadableStream, "cancel"> | null): Promise<null> {
  if (stream) await Promise.allSettled([stream.cancel()]);
  return null;
}

export async function readCappedResponse(resp: Response, maxBytes: number): Promise<string | null> {
  const declared = resp.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) {
      return refuseOversizedBody(resp.body);
    }
  }

  if (resp.body === null) {
    return "";
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        return await refuseOversizedBody(reader);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}
