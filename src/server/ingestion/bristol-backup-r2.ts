const projectOrigin =
  "https://2eb48085dd191ee2016d4a0d28498a68.r2.cloudflarestorage.com";
const objectLimit = 4 * 1024 * 1024;

// The private close operation receives signed URLs for one object only. They
// are consumed at Vercel and never enter a callback URL, receipt, or log.
export function bristolR2Backup(
  day: string,
  bucket: string,
  putUrl: string,
  getUrl: string,
  send: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !/^junkyard-index-rewrite-crawlreports-parallel-[a-z0-9]+$/.test(bucket)
  )
    throw Error("Invalid Bristol backup window or project bucket");
  const path = "/" + bucket + "/bristol-backups/v1/" + day + ".bin";
  const target = (wire: string, put: boolean) => {
    const url = new URL(wire);
    const signing = url.searchParams;
    const signedHeaders = signing.get("X-Amz-SignedHeaders")?.split(";");
    if (
      url.origin !== projectOrigin ||
      url.pathname !== path ||
      url.username ||
      url.password ||
      url.hash ||
      signing.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256" ||
      !/^[0-9a-f]{64}$/.test(signing.get("X-Amz-Signature") ?? "") ||
      !signedHeaders?.includes("host") ||
      (put && !signedHeaders.includes("if-none-match"))
    )
      throw Error(
        "Bristol archive capability is not bound to the private project object",
      );
    return url;
  };
  const write = target(putUrl, true),
    read = target(getUrl, false);
  const request = (url: URL, init: RequestInit) =>
    send(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
  return {
    async create(slot: string, wire: Buffer) {
      if (slot !== day || wire.length < 29 || wire.length > objectLimit)
        throw Error("Invalid Bristol backup write");
      const response = await request(write, {
        method: "PUT",
        headers: { "if-none-match": "*" },
        body: new Uint8Array(wire),
      });
      await response.body?.cancel();
      if (
        response.status !== 200 &&
        response.status !== 201 &&
        response.status !== 412
      )
        throw Error("Bristol backup write was not acknowledged");
    },
    async read(slot: string) {
      if (slot !== day) throw Error("Unexpected Bristol backup read window");
      const response = await request(read, {
        method: "GET",
        cache: "no-store",
      });
      const n = Number(response.headers.get("content-length"));
      if (
        response.status !== 200 ||
        !Number.isSafeInteger(n) ||
        n < 29 ||
        n > objectLimit ||
        !response.body
      ) {
        await response.body?.cancel();
        throw Error("Invalid Bristol archive readback");
      }
      const reader = response.body.getReader();
      const bytes = Buffer.alloc(n);
      let offset = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          if (part.value.byteLength > n - offset) {
            await reader.cancel();
            throw Error("Oversized Bristol backup readback");
          }
          bytes.set(part.value, offset);
          offset += part.value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      if (offset !== n) throw Error("Incomplete Bristol backup readback");
      return bytes;
    },
  };
}
