import { afterEach, expect, test } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { fetchPickapartvaPage } from "./pickapartva-client";
import { PickapartvaCursorSchema } from "./pickapartva-cursor";
import { createPickapartvaCapture } from "./pickapartva-observation";
import { PICKAPARTVA_CATALOG } from "./pickapartva-yard-metadata";

const sourceBody = "<!doctype html><html><body>Catalog</body></html>";
const origin = "https://archive.invalid";
const archive = {
  origin,
  key: "test-key",
  runId: "2cf5963e-0e89-40e8-b1cf-8314f9114053",
};
const sha256 = (bytes: string) =>
  createHash("sha256").update(bytes).digest("hex");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function fakeTransport(archiveSuccess: boolean) {
  const supplier: string[] = [];
  const archived: {
    url: string;
    digest: string | null;
    yards: string | null;
  }[] = [];

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const target = new URL(url);

      if (target.origin === origin) {
        const headers = new Headers(init?.headers);
        archived.push({
          url,
          digest: headers.get("x-native-sha256"),
          yards: headers.get("x-native-yards"),
        });

        return new Response(null, {
          status: archiveSuccess ? 204 : 503,
          headers: { etag: '"' + sha256(sourceBody) + '"' },
        });
      }
      if (url !== PICKAPARTVA_CATALOG)
        throw new Error("Unexpected fixture dispatch.");

      supplier.push(url);

      const request = {
        origin: target.origin,
        path: target.pathname + target.search,
        method: "GET",
      };
      channel("undici:request:create").publish({ request });
      channel("undici:client:sendHeaders").publish({ request });
      channel("undici:request:headers").publish({
        request,
        response: { statusCode: 200 },
      });
      channel("undici:request:trailers").publish({ request });

      const response = new Response(sourceBody, {
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", { value: url });

      return response;
    },
    { preconnect: originalFetch.preconnect },
  );

  return { supplier, archived };
}

test("the winning cursor retains the same one physical GET after the private acknowledgement", async () => {
  const transport = fakeTransport(true);
  const capture = createPickapartvaCapture(archive, []);
  const page = await Effect.runPromise(
    fetchPickapartvaPage(PICKAPARTVA_CATALOG, (request) => request, capture),
  );

  expect(page).toBe(sourceBody);
  expect(transport.supplier).toEqual([PICKAPARTVA_CATALOG]);
  expect(transport.archived).toEqual([]);

  const checkpoint = PickapartvaCursorSchema.parse(
    await capture.close({ source: "pickapartva", phase: "complete" }),
  );

  expect(transport.supplier).toEqual([PICKAPARTVA_CATALOG]);
  expect(transport.archived).toEqual([
    {
      url: expect.stringMatching(
        /\/v1\/vercel\/pickapartva\/attempt\/[^/]+\/observed$/,
      ),
      digest: sha256(sourceBody),
      yards: "TT87,UU81",
    },
  ]);
  if (checkpoint.phase !== "complete" || !checkpoint.nativeEvidence)
    throw new Error("Winning receipt was not pinned.");

  const { documents, documentSha256 } = checkpoint.nativeEvidence;
  expect(documents).toHaveLength(1);
  expect(documentSha256).toBe(
    sha256(
      JSON.stringify(
        documents.map((doc) => [
          doc.attemptId,
          doc.url,
          doc.logicalKeySha256,
          doc.sha256,
          doc.bytes,
        ]),
      ),
    ),
  );
});

test("collector failure preserves ordinary completion and adds no supplier sends", async () => {
  const transport = fakeTransport(false);
  const capture = createPickapartvaCapture(archive, []);

  await Effect.runPromise(
    fetchPickapartvaPage(PICKAPARTVA_CATALOG, (request) => request, capture),
  );

  expect(
    await capture.close({ source: "pickapartva", phase: "complete" }),
  ).toEqual({
    source: "pickapartva",
    phase: "complete",
  });
  expect(transport.supplier).toHaveLength(1);
  expect(transport.archived).toHaveLength(1);
});
