import { autoRecyclerDigest, type AutoRecyclerResponse } from "./archive.ts";
import type { AutoRecyclerDocument } from "./daily.ts";
import {
  autoRecyclerLocalYards,
  autoRecyclerDocumentKey,
  discoverArioPublicKey,
  nativeAutoRecyclerRequest,
  type AutoRecyclerPhysicalRequest,
} from "./request.ts";

export interface AutoRecyclerAcquisition {
  // The shared authority owns the grant before any physical send, response
  // completion, every failure and Retry-After. Unresolved attempts remain fenced.
  receive: (
    request: AutoRecyclerPhysicalRequest,
    consume: (
      response: Response,
      attempt: { id: string; sent: number; received: number },
    ) => Promise<string>,
  ) => Promise<string>;
  // For each (source run, logical key), reuse the original result on retries.
  capture: (key: string, acquire: () => Promise<string>) => Promise<string>;
  save: (receipt: AutoRecyclerResponse, body: Uint8Array | null) => Promise<void>;
  stack: AutoRecyclerResponse["stack"];
  now: () => number;
}

async function readBody(
  response: Response,
  request: AutoRecyclerPhysicalRequest,
  target: "json" | "bootstrap" | "bundle",
) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();

  const mime = {
    json: ["application/json"],
    bootstrap: ["text/html"],
    bundle: ["application/javascript", "text/javascript"],
  };

  const expected = mime[target].includes(type ?? "");
  const reader = response.body?.getReader();

  if (!reader) throw new Error("AutoRecycler response body is missing");

  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== request.url) ||
      response.headers.has("content-range") ||
      response.headers.get("cf-mitigated") === "challenge" ||
      !expected
    )
      throw new Error(
        "AutoRecycler returned an incomplete native " +
          target +
          " response (HTTP " +
          response.status +
          ")",
      );
    const chunks: Uint8Array[] = [];
    let length = 0;

    for (;;) {
      const next = await reader.read();

      if (next.done) break;
      length += next.value.byteLength;

      if (length > 16777216) throw new Error("AutoRecycler receipt exceeds 16 MiB");
      chunks.push(next.value);
    }

    const declared = response.headers.get("content-length");

    if (
      !length ||
      (declared !== null &&
        !response.headers.has("content-encoding") &&
        (!/^\d+$/.test(declared) || Number(declared) !== length))
    )
      throw new Error("AutoRecycler response was truncated");
    const bytes = Buffer.concat(chunks, length);

    return {
      bytes,
      body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export function autoRecyclerReader(acquisition: AutoRecyclerAcquisition) {
  let key: Promise<string> | undefined;

  const receive = (
    logical: string,
    request: AutoRecyclerPhysicalRequest,
    kind: "json" | "bootstrap" | "bundle",
  ) =>
    acquisition.capture(logical, () =>
      acquisition.receive(request, async (response, attempt) => {
        const { bytes, body } = await readBody(response, request, kind);
        const finished = acquisition.now();

        const receipt = {
          key: logical,
          ...attempt,
          stack: acquisition.stack,
          method: request.method,
          url: request.url,
          requestBodySha256: autoRecyclerDigest(request.method === "GET" ? "" : request.init.body),
          localYards: autoRecyclerLocalYards(request.scope),
          status: 200,
          challenge: false,
          complete: true,
          finished,
          sha256: autoRecyclerDigest(bytes),
          bytes: bytes.byteLength,
        } as const;

        // The bootstrap JavaScript contains the current public client key. Only
        // its digest and physical timing enter the sealed archive.
        await acquisition.save(receipt, kind === "json" ? bytes : null);

        return body;
      }),
    );

  return async (request: AutoRecyclerDocument) => {
    if (request.kind === "directory" || request.kind === "ranks") {
      // A new invocation reuses the two captured bootstrap observations. The
      // run-scoped session is private and never becomes an inventory receipt.
      key ??= discoverArioPublicKey((post) => {
        const entry = post.url === "https://ario.autorecycler.io/" ? "bootstrap" : "bundle";

        return receive("ario/" + entry, post, entry);
      });
    }

    const publicKey = key ? await key : null;
    const physical = nativeAutoRecyclerRequest(request, publicKey, acquisition.now());

    return receive(autoRecyclerDocumentKey(request), physical, "json");
  };
}
