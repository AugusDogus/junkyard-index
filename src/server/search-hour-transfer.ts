export class HourUnavailable extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}

export async function boundedText(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
) {
  if (!stream) throw new HourUnavailable(400, "missing-body");
  const reader = stream.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0,
    text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > limit) {
        await reader.cancel();
        throw new HourUnavailable(413, "body-too-large");
      }
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
