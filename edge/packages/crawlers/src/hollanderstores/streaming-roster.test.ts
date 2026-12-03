import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { parseHollanderRoster } from "./roster.ts";
import { streamHollanderRoster } from "./streaming-roster.ts";
import { HOLLANDER_YARDS } from "./yards.ts";

const yard = HOLLANDER_YARDS[0];

if (!yard) throw new Error("Missing Hollander yard fixture.");

const html = `<!doctype html><html><body>
  <!-- <a class="hpdcLogo">Unexpected</a> -->
  <a class="hpdcLogo">${yard.logo}</a>
  <p>Showing <b>2</b> Vehicles in Inventory</p>
  <script>const ignored = '<div class="individualPartHolder">'</script>
  <div class="individualPartHolder"><span>&#39;20 Ford Focus</span>
    <li>VIN X</li><li>Stock# X</li><a href="/VehicleDealerShowParts/${yard.tenant}/1">First</a></div>
  <div class="individualPartHolder"><span>&#39;21  Model &amp; Variant</span>
    <li>VIN Y</li><li>Stock# Y</li><a href="/VehicleDealerShowParts/${yard.tenant}/2">Second</a></div>
</body></html>`;

const raw = new TextEncoder().encode(html);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const receipt = { bytes: raw.length, sha256: sha256(raw) };

function stream(bytes: Uint8Array) {
  let offset = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const block = bytes.subarray(offset, offset + 3);
      offset += block.length;
      controller.enqueue(block);
    },
  });
}

test("streams split tags and preserves archived card ordering and encoded fields", async () => {
  const expected = await Effect.runPromise(parseHollanderRoster(yard, html));

  expect(await streamHollanderRoster(yard, stream(raw), receipt)).toEqual({
    yard: expected.yard,
    total: expected.total,
    rows: expected.rows,
  });
});

test("fails a mismatched digest and refuses a truncated, correctly hashed body", async () => {
  await expect(
    streamHollanderRoster(yard, stream(raw), { ...receipt, sha256: "0".repeat(64) }),
  ).rejects.toThrow("did not reconcile");

  const truncated = raw.subarray(0, raw.length - 7);
  await expect(
    streamHollanderRoster(yard, stream(truncated), {
      bytes: truncated.length,
      sha256: sha256(truncated),
    }),
  ).rejects.toThrow("truncated");
});
