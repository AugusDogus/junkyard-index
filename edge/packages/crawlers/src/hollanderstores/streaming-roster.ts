import { createHash } from "node:crypto";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import { validateHollanderPage } from "./census-page.ts";
import { hollanderElements, hollanderText } from "./html.ts";
import {
  hollanderCardStart,
  parseHollanderCard,
  type HollanderPage,
  type HollanderRow,
} from "./roster.ts";
import { usesHollanderPaging, type HollanderYard } from "./yards.ts";

const maxRegion = 1024 * 1024;
const htmlClose = /<\/html\s*>\s*$/i;

export async function streamHollanderRoster(
  yard: HollanderYard,
  stream: ReadableStream<Uint8Array>,
  expected: { bytes: number; sha256: string },
): Promise<HollanderPage> {
  if (usesHollanderPaging(yard)) throw new Error("Expected a Hollander card roster.");

  const hash = createHash("sha256");
  let size = 0;

  const checked = stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;

        if (size > expected.bytes) throw new Error("Hollander roster exceeded its archived size.");
        hash.update(chunk);
        controller.enqueue(chunk);
      },
    }),
  );

  const cleaned = new HTMLRewriter()
    .on("script, style", {
      element: (element) => {
        element.remove();
      },
    })
    .onDocument({
      comments: (comment) => {
        comment.remove();
      },
    })
    .transform(new Response(checked, { headers: { "content-type": "text/html;charset=utf-8" } }));

  if (!cleaned.body) throw new Error("Missing streamed Hollander HTML body.");

  const reader = cleaned.body.getReader();
  const decode = new TextDecoder("utf-8", { fatal: true });
  const rows: HollanderRow[] = [];
  let buffered = "";
  let inCards = false;
  let logoCount = 0;
  let count = 0;
  let total = 0;

  const region = (raw: string) => {
    if (raw.length > maxRegion) throw new Error("Hollander card region exceeded its memory bound.");
    const html = stripInventoryRawText(raw);

    for (const { tag, body } of hollanderElements(html, "a")) {
      if (!(inventoryHtmlAttribute(tag, "class") ?? "").split(/\s+/).includes("hpdcLogo")) continue;

      if (++logoCount !== 1 || hollanderText(body) !== yard.logo)
        throw new Error("Hollander Stores yard identity changed.");
    }

    for (const [, value] of hollanderText(html).matchAll(/Showing (\d+) Vehicles in Inventory/g)) {
      if (++count > 1) throw new Error("Hollander Stores inventory count is ambiguous.");
      total = Number(value);
    }

    if (inCards) {
      if (rows.length >= 25_000) throw new Error("Hollander card roster exceeded its row bound.");
      rows.push(parseHollanderCard(yard, html));
    }
  };

  const drain = () => {
    let start = 0;

    for (const marker of buffered.matchAll(hollanderCardStart())) {
      region(buffered.slice(start, marker.index));
      inCards = true;
      start = marker.index + marker[0].length;
    }

    buffered = buffered.slice(start);

    if (buffered.length > maxRegion)
      throw new Error("Hollander card region exceeded its memory bound.");
  };

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;
      buffered += decode.decode(chunk.value, { stream: true });
      drain();
    }

    buffered += decode.decode();
    drain();

    if (!inCards || !htmlClose.test(buffered))
      throw new Error("Hollander store document is truncated.");
    region(buffered);
  } catch (error) {
    await reader.cancel(error);
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (
    size !== expected.bytes ||
    hash.digest("hex") !== expected.sha256 ||
    logoCount !== 1 ||
    count !== 1
  )
    throw new Error("Hollander card body, yard identity or inventory count did not reconcile.");

  const page = { yard: yard.code, total, rows };
  validateHollanderPage(yard, page);

  return page;
}
