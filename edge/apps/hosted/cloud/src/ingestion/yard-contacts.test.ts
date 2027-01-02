import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { ChunkContactCheck } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { reportYardContacts, type YardContactsWebhook } from "./yard-contacts.ts";

const KEY = "contact-notices/v1/nvpap.json";

const henderson = (changes: ChunkContactCheck["changes"]): ChunkContactCheck => ({
  yard: "1075",
  name: "Nevada Pic-A-Part Henderson",
  changes,
});

const zip = (theirs: string) => ({ field: "postalCode" as const, ours: "89011", theirs });
const phone = { field: "phone" as const, ours: "702-565-1414", theirs: "702-555-0100" };

function harness() {
  const objects = new Map<string, string>();
  const sent: YardContactsWebhook[] = [];

  // SAFETY: the notice only gets and puts one text object.
  const bucket = {
    get: (key) => {
      const text = objects.get(key);

      return Effect.succeed(text === undefined ? null : { text: () => Effect.succeed(text) });
    },
    put: (key, value) => Effect.sync(() => void objects.set(key, String(value))),
  } as HandoffBucket;

  const report = (checks: readonly ChunkContactCheck[], delivered = true) =>
    Effect.runPromise(
      reportYardContacts({
        source: "nvpap",
        day: "2027-01-02",
        checks,
        bucket,
        send: (input) =>
          Effect.sync(() => {
            sent.push(input);

            return delivered;
          }),
      }),
    );

  return { objects, sent, report };
}

describe("reportYardContacts", () => {
  test("sends one plain notice for a change and nothing when the next run sees the same", async () => {
    const { sent, report } = harness();
    const checks = [henderson([zip("89015"), phone])];

    expect(await report(checks)).toBe(true);
    expect(await report(checks)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      event: "ingestion.yard_contact_changed",
      data: { source: "nvpap", day: "2027-01-02", yards: checks },
    });
    expect(sent[0]?.key).toMatch(/^nvpap:[0-9a-f]{12}$/u);
    expect(sent[0]?.data.summary).toBe(
      'The nvpap site shows different contact details on 2027-01-02. Nevada Pic-A-Part Henderson: ZIP ours "89011", theirs "89015"; phone ours "702-565-1414", theirs "702-555-0100". This does not hold back any cars.',
    );

    await report([henderson([zip("89099")])]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.key).not.toBe(sent[0]?.key);
  });

  test("a failed send is not saved, so the next run sends it again", async () => {
    const { objects, sent, report } = harness();
    const checks = [henderson([zip("89015")])];

    expect(await report(checks, false)).toBe(false);
    expect(objects.has(KEY)).toBe(false);
    expect(await report(checks)).toBe(true);
    expect(sent).toHaveLength(2);
    expect(objects.has(KEY)).toBe(true);
  });

  test("a value that returns to ours clears the saved notice, so the same change is sent again", async () => {
    const { objects, sent, report } = harness();
    const changed = [henderson([zip("89015")])];

    await report(changed);
    await report([henderson([])]);
    expect(JSON.parse(objects.get(KEY) ?? "")).toEqual({ version: 1, reported: {} });
    expect(sent).toHaveLength(1);

    await report(changed);
    expect(sent).toHaveLength(2);
  });

  test("a yard the run did not accept keeps its saved notice", async () => {
    const { sent, report } = harness();

    await report([henderson([zip("89015")])]);
    await report([{ yard: "1074", name: "Nevada Pic-A-Part North Las Vegas", changes: [] }]);
    await report([henderson([zip("89015")])]);
    expect(sent).toHaveLength(1);
  });
});
