import { expect, test } from "bun:test";
import { Effect } from "effect";
import { withLoopbackUndici } from "./loopback-undici-test-support";
import { streamPullNSaveInventoryWithRequestGate } from "./pullnsave-connector";
import { capturePullNSaveChunk } from "./pullnsave-observation";

const yards = [1, 2, 3, 4, 5, 6, 7, 9];
const selector =
  '<select id="pns_yard">' +
  yards
    .map((yard) => `<option value="${yard}">Synthetic yard ${yard}</option>`)
    .join("") +
  '</select><script>var pns_inventory_sf_ajax = {"nonce":"synthetic"};</script>';
const inventory = Array.from({ length: 108 }, (_, i) => ({
  astStoreNumber: yards[i % yards.length],
  stockId: `FIXTURE-${i}`,
  vin: `MOCK${String(i).padStart(13, "0")}`,
  year: 2010,
  make: "Toyota",
  model: "Corolla",
}));

test("the ordinary Pull-N-Save connector sends each fixture request once with the same bytes", async () => {
  const list = Buffer.from(selector);
  const pages = [
    Buffer.from(JSON.stringify(inventory.slice(0, 100))),
    Buffer.from(JSON.stringify(inventory.slice(100))),
  ];
  const sends: [string | undefined, string | undefined, string][] = [];
  await withLoopbackUndici(
    async (req, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString();
      sends.push([req.method, req.headers.host, body]);
      const row =
        req.url === "/inventory/"
          ? list
          : pages.find(
              (_, i) =>
                body === JSON.stringify({ pageNumber: i + 1, pageSize: 100 }),
            );
      if (!row) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { "content-length": row.byteLength }).end(row);
    },
    async () => {
      const { value, receipt } = await capturePullNSaveChunk(1, () =>
        Effect.runPromise(
          streamPullNSaveInventoryWithRequestGate(
            { maxPages: 2, onBatch: () => Effect.void },
            (work) => work,
          ),
        ),
      );
      expect(value.status).toBe("complete");
      expect(value.count).toBe(108);
      if (!receipt) throw new Error("The chunk kept no receipt.");
      expect(receipt.page).toBe(1);
      expect(
        receipt.responses.map((row) => Buffer.from(row.body, "base64")),
      ).toEqual([list, ...pages]);
      for (const row of receipt.responses) {
        expect(row.sentAt).toBeLessThanOrEqual(row.receivedAt);
        expect(row.receivedAt).toBeLessThanOrEqual(row.finishedAt);
      }
    },
  );
  expect(sends).toEqual([
    ["GET", "www.pullnsave.com", ""],
    ["POST", "app.pullnsaveapp.com", '{"pageNumber":1,"pageSize":100}'],
    ["POST", "app.pullnsaveapp.com", '{"pageNumber":2,"pageSize":100}'],
  ]);
});
