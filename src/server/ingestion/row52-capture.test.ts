import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { withLoopbackUndici } from "./loopback-undici-test-support";
import { row52Capture } from "./row52-capture";

test("the ordinary socket and native archive receive the same Row52 response once", async () => {
  const bytes = Buffer.from('\ufeff{"@odata.context":"é","value":[]}');
  const digest = createHash("sha256").update(bytes).digest("hex");
  const yardRequests: string[] = [];
  const writes: {
    authorization?: string;
    yards?: unknown;
    sha256?: unknown;
    body: Buffer;
  }[] = [];
  let refuse = false;
  await withLoopbackUndici(
    async (req, res) => {
      if (req.headers.host === "api.row52.com") {
        yardRequests.push(`${req.headers.authorization ?? ""}${req.url}`);
        res.writeHead(200, { "content-type": "application/json" }).end(bytes);
        return;
      }
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(Buffer.from(chunk));
      writes.push({
        authorization: req.headers.authorization,
        yards: req.headers["x-native-yards"],
        sha256: req.headers["x-native-sha256"],
        body: Buffer.concat(body),
      });
      res.writeHead(refuse ? 503 : 204, { etag: `"${digest}"` }).end();
    },
    async (origin) => {
      const capture = () =>
        row52Capture(
          { mode: "observed", budget: { origin, key: "fixture" } },
          { runId: randomUUID(), day: new Date().toISOString().slice(0, 10) },
          { source: "row52", skip: 0, afterLocationId: 0, locationIds: [] },
        );
      const read = async (c: ReturnType<typeof capture>) => {
        const response = await c.document([2, 13])(
          "https://api.row52.com/odata/Vehicles",
          { signal: AbortSignal.timeout(5000) },
        );
        return Buffer.from(await response.arrayBuffer());
      };

      const successful = capture();
      expect(await read(successful)).toEqual(bytes);
      expect(successful.checkpoint()?.[0]?.sha256).toBe(digest);

      refuse = true;
      const failed = capture();
      expect(await read(failed)).toEqual(bytes);
      expect(failed.checkpoint()).toBeNull();
    },
  );
  const archived = {
    authorization: "Bearer fixture",
    yards: "13,2",
    sha256: digest,
    body: bytes,
  };
  expect(writes).toEqual([archived, archived]);
  expect(yardRequests).toEqual(["/odata/Vehicles", "/odata/Vehicles"]);
});
