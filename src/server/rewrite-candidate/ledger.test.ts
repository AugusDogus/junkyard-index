import { expect, test } from "bun:test";
import {
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
} from "~/lib/search-observation-period";
import { admitScript, reserveScript, slotLedger } from "./ledger";

test("each window reserves hour 47 in its own Redis ledger with its own clock bounds", async () => {
  for (const start of [FIRST_SEARCH_WINDOW, NEXT_SEARCH_WINDOW] as const) {
    const calls: { keys: string[]; args: (string | number)[] }[] = [];
    const ledger = slotLedger(async (script, keys, args) => {
      calls.push({ keys, args });
      if (script === admitScript) return 1;
      if (script === reserveScript) return "fresh";
      return Array(16).fill(null);
    }, start);
    const key = "junkyard-index:rewrite:candidate:v1:" + start + ":47";
    const open = start + 48 * 3600000 + 720000;
    const close = start + 5 * 86400000;
    const ttl = (start + 9 * 86400000) / 1000;
    const buyer = "1".repeat(64),
      claim = "2".repeat(64),
      predicate = "3".repeat(64);
    expect(await ledger.admit(47, buyer)).toBe(true);
    expect(await ledger.reserve(47, 15, claim, predicate)).toBe("fresh");
    expect(await ledger.digests(47)).toEqual(Array(16).fill(null));
    expect(calls).toEqual([
      { keys: [key + ":scan"], args: [buyer, open, close, ttl] },
      { keys: [key], args: ["slot:15", claim, predicate, open, close, ttl] },
      { keys: [key], args: [] },
    ]);
  }
});
