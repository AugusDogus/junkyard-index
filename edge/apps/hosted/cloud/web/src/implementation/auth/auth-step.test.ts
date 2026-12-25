import { afterEach, expect, test } from "bun:test";
import { signInWithEmail } from "./auth-step.tsx";

const original = {
  fetch: globalThis.fetch,
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
};

afterEach(() => {
  globalThis.fetch = original.fetch;

  if (original.window) Object.defineProperty(globalThis, "window", original.window);
  else Reflect.deleteProperty(globalThis, "window");
});

function page(status: number) {
  const events: unknown[] = [];
  const target = new EventTarget();
  target.addEventListener("analytics:capture", (event) => {
    if (event instanceof CustomEvent) events.push(event.detail);
  });

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(target, { location: new URL("https://junkyardindex.com/search") }),
  });

  globalThis.fetch = Object.assign(
    async () => Response.json(status === 200 ? { user: {} } : { message: "No" }, { status }),
    { preconnect: original.fetch.preconnect },
  );

  return events;
}

const values = { name: "Sam", email: "sam@example.com", password: "Sandbox-Test-9182" };

test("signing up in a pop-up reports signup_completed once, without trial intent", async () => {
  const events = page(200);
  expect(await signInWithEmail("sign-up", values, false)).toBeNull();
  expect(events).toEqual([
    {
      event: "signup_completed",
      properties: { method: "email", has_trial_intent: false, source: "inline_modal" },
    },
  ]);
});

test("signing in, or a refused sign-up, reports no sign-up", async () => {
  const events = page(200);
  expect(await signInWithEmail("sign-in", values, false)).toBeNull();
  expect(events).toEqual([]);

  const refused = page(422);
  expect(await signInWithEmail("sign-up", values, false)).toBe("No");
  expect(refused).toEqual([]);
});
