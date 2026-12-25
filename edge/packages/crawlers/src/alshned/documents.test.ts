import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readCollection } from "./catalog.ts";
import { ALSHNED_CONTACT, parseOwner } from "./native.ts";

const address = "1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States";

const contact = `<html><head><link rel="canonical" href="${ALSHNED_CONTACT}"></head><body>
<main>${address}</main><footer>Alshned Auto Parts ${address} +1 267-818-9509</footer></body></html>`;

test("rejects an incomplete contact page or a changed physical owner", () => {
  expect(Effect.runSync(parseOwner(contact))).toHaveLength(64);

  for (const raw of [
    contact.slice(0, -7),
    contact.replace("+1 267-818-9509", ""),
    contact.replace("<main>", "<main>Access denied "),
  ]) {
    expect(Effect.runSync(Effect.flip(parseOwner(raw))).url).toBe(ALSHNED_CONTACT);
  }
});

test("rejects a collection published at a foreign origin", () => {
  const url = "https://example.org/collections/new-arrivals-1";
  expect(Effect.runSync(Effect.flip(readCollection(contact, url))).message).toContain(
    "listing destination",
  );
});
