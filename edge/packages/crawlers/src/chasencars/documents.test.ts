import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readChaseCatalog, readChaseOwner, readChaseYard } from "./documents.ts";
import { CHASENCARS_OWNER, CHASENCARS_YARD_URL, CHASENCARS_CATALOG } from "./yard.ts";

function control(url: string, text: string) {
  return `<html><head><link rel="canonical" href="${url}"></head><body>Chase N Cars 6471 State Highway 66 Tulsa, OK 74131 <a href="tel:9185848483">Call</a><a href="${CHASENCARS_CATALOG}">Inventory</a>${text}</body></html>`;
}

test("owner and yard independently establish self-service inventory at the Tulsa address", async () => {
  const owner = control(
    CHASENCARS_OWNER,
    "Simply bring your tools, remove the part yourself. Search our yard inventory online!",
  );

  const yard = control(
    CHASENCARS_YARD_URL,
    "We are a U-pull It Salvage Yard located Tulsa, Oklahoma. Bring your tools, pull the part yourself.",
  );

  await Effect.runPromise(readChaseOwner(owner));
  await Effect.runPromise(readChaseYard(yard));
  expect((await Effect.runPromise(readChaseYard(owner).pipe(Effect.flip))).url).toBe(
    CHASENCARS_YARD_URL,
  );
  expect(
    (await Effect.runPromise(readChaseOwner(owner.replace("6471", "6472")).pipe(Effect.flip)))
      .message,
  ).toContain("physical address");
});

test("rejects unchecked inventory pagination", async () => {
  const html = control(
    CHASENCARS_CATALOG,
    '<script>$("#vehicles").DataTable({serverSide:true})</script>',
  );

  const err = await Effect.runPromise(readChaseCatalog(html).pipe(Effect.flip));
  expect(err.message).toContain("local DOM pagination");
});

test("retains the original canonical attribute spelling", async () => {
  const owner = control(
    CHASENCARS_OWNER,
    "Simply bring your tools, remove the part yourself. Search our yard inventory online!",
  );

  const altered = owner.replace('href="https:', 'href=" https:');
  const error = await Effect.runPromise(readChaseOwner(altered).pipe(Effect.flip));
  expect(error.message).toContain("canonical destination");
});
