import { afterEach, beforeEach, expect, test } from "bun:test";
import { Submission } from "./submission.ts";

const HOUR = 60 * 60 * 1000;

const POST = {
  kind: "post",
  values: {
    partName: "Headlight",
    partNumber: "",
    yearMin: "2015",
    yearMax: "2018",
    make: "BMW",
    model: "330i",
    trim: " ",
    referenceVin: "",
    preferredYard: "",
    destinationZip: "78701",
    deliveryPreference: "ship_to_me",
    bountyDollars: "175",
    shippingDollars: "35",
    notes: " No broken tabs ",
  },
} as const;

class MemoryStorage implements Storage {
  readonly entries = new Map<string, string>();
  get length() {
    return this.entries.size;
  }
  clear = () => this.entries.clear();
  getItem = (key: string) => this.entries.get(key) ?? null;
  key = (index: number) => [...this.entries.keys()][index] ?? null;
  removeItem = (key: string) => void this.entries.delete(key);
  setItem = (key: string, value: string) => void this.entries.set(key, value);
}

const original = {
  local: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
  session: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage"),
};

const useTab = (session: Storage) =>
  Object.defineProperty(globalThis, "sessionStorage", { value: session, configurable: true });

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
  });
  useTab(new MemoryStorage());
});

afterEach(() => {
  if (original.local) Object.defineProperty(globalThis, "localStorage", original.local);
  else Reflect.deleteProperty(globalThis, "localStorage");

  if (original.session) Object.defineProperty(globalThis, "sessionStorage", original.session);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
});

test("a submission is taken once", async () => {
  const held = Submission.hold(POST);
  expect(await Submission.take(held)).toBe(true);
  expect(await Submission.take(held)).toBe(false);
});

test("two takers at once get it once", async () => {
  const held = Submission.hold(POST);
  const taken = await Promise.all([Submission.take(held), Submission.take(held)]);
  expect(taken.filter(Boolean)).toHaveLength(1);
});

test("a page load finishes only what this tab left to sign in for", async () => {
  expect(await Submission.takeReturning()).toBeNull();

  const held = Submission.hold(POST);
  // Submitted, but the pop-up is still open: a reload sends nothing.
  expect(await Submission.takeReturning()).toBeNull();

  Submission.leave(held);
  const tab = globalThis.sessionStorage;
  useTab(new MemoryStorage());
  expect(await Submission.takeReturning()).toBeNull();

  useTab(tab);
  expect(await Submission.takeReturning()).toEqual({ expired: false, submission: held });
  expect(await Submission.takeReturning()).toBeNull();
});

test("cancelling forgets the submission", async () => {
  const held = Submission.hold(POST);
  Submission.leave(held);
  Submission.discard(held);
  expect(await Submission.takeReturning()).toBeNull();
  expect(await Submission.take(held)).toBe(false);
});

test("after an hour a submission only refills the form", async () => {
  const start = Date.now();
  const held = Submission.hold(POST, start);
  Submission.leave(held);
  expect(await Submission.takeReturning(start + HOUR + 1)).toEqual({
    expired: true,
    submission: held,
  });

  const late = Submission.hold(POST, start);
  Submission.leave(late);
  expect(await Submission.takeReturning(start + 8 * 24 * HOUR)).toBeNull();
});

test("submissions in two tabs do not replace each other", async () => {
  const first = Submission.hold(POST);
  const second = Submission.hold(POST);
  expect(second.id).not.toBe(first.id);
  expect(await Submission.take(first)).toBe(true);
  expect(await Submission.take(second)).toBe(true);
});

test("stored data that is not a submission is ignored", async () => {
  const held = Submission.hold(POST);
  Submission.leave(held);

  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);

    if (key)
      localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), action: "accept_offer" }));
  }

  expect(await Submission.takeReturning()).toBeNull();
});

test("without storage the open page can still finish, once", async () => {
  Reflect.deleteProperty(globalThis, "localStorage");
  const held = Submission.hold(POST);
  expect(await Submission.take(held)).toBe(true);
  expect(await Submission.take(held)).toBe(false);
});

test("a stored action other than a post or a profile is never read", async () => {
  const held = Submission.hold(POST);
  Submission.leave(held);
  localStorage.setItem(
    `jyi:submission:${held.id}`,
    JSON.stringify({
      ...held,
      form: { kind: "offer", bountyId: held.id, values: { offerDollars: "100" } },
    }),
  );
  expect(await Submission.takeReturning()).toBeNull();
});

test("a post becomes its command, with its id as the request id", () => {
  const post = Submission.hold(POST);

  expect(Submission.command(post)).toMatchObject({
    action: "create_bounty",
    requestId: post.id,
    yearMin: 2015,
    trim: undefined,
    notes: "No broken tabs",
    bountyCents: 17_500,
    shippingCents: 3500,
  });
});

test("a form sent without an answer keeps its id until something changes", () => {
  const start = Date.now();
  const first = Submission.hold(POST, start);
  Submission.sending(first);
  expect(Submission.hold(POST, start).id).toBe(first.id);

  const changed = { ...POST, values: { ...POST.values, bountyDollars: "200" } };
  expect(Submission.hold(changed, start).id).not.toBe(first.id);
  expect(Submission.hold(POST, start + HOUR + 1).id).not.toBe(first.id);

  Submission.answered();
  expect(Submission.hold(POST, start).id).not.toBe(first.id);
});
