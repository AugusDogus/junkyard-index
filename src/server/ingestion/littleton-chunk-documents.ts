import {
  LITTLETON_CONTEXT_URLS,
  LITTLETON_SEARCH_URL,
} from "./littleton-yard-metadata";
import {
  littletonHash,
  littletonQuery,
  parseLittletonInventory,
} from "./littleton-parser";
import type { OrdinaryProviderArchive } from "./ordinary-provider-archive";

export function validateLittletonChunkDocuments(
  attempts: OrdinaryProviderArchive["attempts"],
  before: number,
  after: number,
  terminal: boolean,
) {
  const pages = after - before;
  const opening = LITTLETON_CONTEXT_URLS.length;
  if (
    pages < 1 ||
    pages > 32 ||
    attempts.length !== opening + pages + (terminal ? opening : 0)
  )
    throw new Error(
      "Littleton archive lacks the opening controls, winning queries or final closing controls.",
    );
  for (const [index, url] of LITTLETON_CONTEXT_URLS.entries()) {
    for (const offset of terminal ? [0, opening + pages] : [0]) {
      const control = attempts[offset + index];
      if (
        control?.target !== url ||
        control.method !== "GET" ||
        !control.document
      )
        throw new Error(
          "Littleton archive control order or original response is missing.",
        );
    }
  }
  const inventory = attempts[1]?.document;
  if (!inventory)
    throw new Error("Littleton archive has no official inventory table.");
  const { pairs } = parseLittletonInventory(inventory.text);
  if (after > pairs.length || terminal !== (after === pairs.length))
    throw new Error(
      "Littleton archived query range differs from the official table.",
    );
  for (const [i, pair] of pairs.slice(before, after).entries()) {
    const attempt = attempts[opening + i];
    const requestHash = littletonHash(littletonQuery(pair));
    if (
      attempt?.target !== LITTLETON_SEARCH_URL ||
      attempt.method !== "POST" ||
      !attempt.document ||
      attempt.requestSha256 !== requestHash
    )
      throw new Error(
        "Littleton archive lacks the exact search request and response for its winning query.",
      );
  }
}
