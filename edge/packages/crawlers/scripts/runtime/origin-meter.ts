/** Count the receiving side of every loopback call, including replays and misses. */
export function originMeter() {
  const counts = {
    attempts: 0,
    nativeDocuments: 0,
    endOfInput: 0,
    preservedPhotos: 0,
    storageCalls: 0,
    storageReads: 0,
    storageWrites: 0,
    storageConflicts: 0,
    maxStoredBytes: 0,
    maxStorageReadBytes: 0,
  };

  return {
    summary: () => Response.json(counts),
    record: async (request: Request, handle: (request: Request) => Promise<Response>) => {
      const path = new URL(request.url).pathname;

      const store =
        path.startsWith("/urgiis-storage/") ||
        path.startsWith("/chesterfield/state/") ||
        request.headers.has("x-stage-run");

      counts.attempts++;

      if (store) {
        counts.storageCalls++;

        if (request.method === "GET") counts.storageReads++;
        else {
          counts.storageWrites++;
          counts.maxStoredBytes = Math.max(
            counts.maxStoredBytes,
            (await request.clone().arrayBuffer()).byteLength,
          );
        }
      }

      const response = await handle(request);

      if (store) {
        if (response.status === 409) counts.storageConflicts++;

        if (request.method === "GET" && response.ok) {
          const bytes = await response.arrayBuffer();
          counts.maxStorageReadBytes = Math.max(counts.maxStorageReadBytes, bytes.byteLength);

          return new Response(bytes, { status: response.status, headers: response.headers });
        }
      } else if (response.ok && path.startsWith("/chesterfield/photo/")) counts.preservedPhotos++;
      else if (response.ok) counts.nativeDocuments++;
      else if (response.status === 404) counts.endOfInput++;

      return response;
    },
  };
}
