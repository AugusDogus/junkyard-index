import { afterEach, beforeEach, expect, test } from "bun:test";
import { loadBountyHandoff } from "./client.ts";

const realFetch = globalThis.fetch;
const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let reported: unknown[] = [];

beforeEach(() => {
  reported = [];
  const target = new EventTarget();
  target.addEventListener("analytics:capture", (event) => {
    if (event instanceof CustomEvent) reported.push(event.detail);
  });
  Object.defineProperty(globalThis, "window", { value: target, configurable: true });
});

afterEach(() => {
  globalThis.fetch = realFetch;

  if (realWindow) Object.defineProperty(globalThis, "window", realWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

const answer = (response: () => Promise<Response>) => {
  globalThis.fetch = Object.assign(response, { preconnect: realFetch.preconnect });

  return loadBountyHandoff("550e8400-e29b-41d4-a716-446655440000");
};

test("only the server saying so closes the details", async () => {
  const message = "These details are shown only while the payment is held.";

  expect(await answer(async () => Response.json({ error: message }, { status: 409 }))).toEqual({
    state: "closed",
    message,
  });
  expect(reported).toEqual([]);
});

test("a missing route or an unreadable answer can be tried again, and is reported by status only", async () => {
  for (const [response, status] of [
    [new Response(null, { status: 404 }), 404],
    [Response.json({ kind: "ship", shipTo: { line1: "100 Test Street" } }), 200],
  ] as const) {
    reported = [];
    expect(await answer(async () => response)).toMatchObject({ state: "failed" });
    expect(reported).toEqual([{ event: "bounty_details_failed", properties: { status } }]);
  }
});

test("no signal, a server error and an ended session are not reported twice", async () => {
  expect(await answer(() => Promise.reject(new Error("offline")))).toMatchObject({
    state: "failed",
  });
  expect(
    await answer(async () => Response.json({ error: "Try again." }, { status: 503 })),
  ).toMatchObject({ state: "failed" });
  expect(await answer(async () => new Response(null, { status: 401 }))).toEqual({
    state: "signed_out",
  });
  expect(reported).toEqual([]);
});
