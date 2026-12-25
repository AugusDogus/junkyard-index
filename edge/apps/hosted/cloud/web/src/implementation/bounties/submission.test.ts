import { afterEach, beforeEach, expect, test } from "bun:test";
import { BountySubmission } from "./submission.ts";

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
  const held = BountySubmission.hold(POST);
  expect(await BountySubmission.take(held)).toBe(true);
  expect(await BountySubmission.take(held)).toBe(false);
});

test("two takers at once get it once", async () => {
  const held = BountySubmission.hold(POST);
  const taken = await Promise.all([BountySubmission.take(held), BountySubmission.take(held)]);
  expect(taken.filter(Boolean)).toHaveLength(1);
});

test("a page load finishes only what this tab left to sign in for", async () => {
  expect(await BountySubmission.takeReturning()).toBeNull();

  const held = BountySubmission.hold(POST);
  // Submitted, but the pop-up is still open: a reload sends nothing.
  expect(await BountySubmission.takeReturning()).toBeNull();

  BountySubmission.leave(held);
  const tab = globalThis.sessionStorage;
  useTab(new MemoryStorage());
  expect(await BountySubmission.takeReturning()).toBeNull();

  useTab(tab);
  expect(await BountySubmission.takeReturning()).toEqual({ expired: false, submission: held });
  expect(await BountySubmission.takeReturning()).toBeNull();
});

test("cancelling forgets the submission", async () => {
  const held = BountySubmission.hold(POST);
  BountySubmission.leave(held);
  BountySubmission.discard(held);
  expect(await BountySubmission.takeReturning()).toBeNull();
  expect(await BountySubmission.take(held)).toBe(false);
});

test("after an hour a submission only refills the form", async () => {
  const start = Date.now();
  const held = BountySubmission.hold(POST, start);
  BountySubmission.leave(held);
  expect(await BountySubmission.takeReturning(start + HOUR + 1)).toEqual({
    expired: true,
    submission: held,
  });

  const late = BountySubmission.hold(POST, start);
  BountySubmission.leave(late);
  expect(await BountySubmission.takeReturning(start + 8 * 24 * HOUR)).toBeNull();
});

test("submissions in two tabs do not replace each other", async () => {
  const first = BountySubmission.hold(POST);
  const second = BountySubmission.hold(POST);
  expect(second.id).not.toBe(first.id);
  expect(await BountySubmission.take(first)).toBe(true);
  expect(await BountySubmission.take(second)).toBe(true);
});

test("stored data that is not a submission is ignored", async () => {
  const held = BountySubmission.hold(POST);
  BountySubmission.leave(held);

  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);

    if (key)
      localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), action: "accept_offer" }));
  }

  expect(await BountySubmission.takeReturning()).toBeNull();
});

test("without storage the open page can still finish, once", async () => {
  Reflect.deleteProperty(globalThis, "localStorage");
  const held = BountySubmission.hold(POST);
  expect(await BountySubmission.take(held)).toBe(true);
  expect(await BountySubmission.take(held)).toBe(false);
});

test("a stored action other than a post or a profile is never read", async () => {
  const held = BountySubmission.hold(POST);
  BountySubmission.leave(held);
  localStorage.setItem(
    `jyi:submission:${held.id}`,
    JSON.stringify({
      ...held,
      form: { kind: "offer", bountyId: held.id, values: { offerDollars: "100" } },
    }),
  );
  expect(await BountySubmission.takeReturning()).toBeNull();
});

test("a post becomes its command, with its id as the request id", () => {
  const post = BountySubmission.hold(POST);

  expect(BountySubmission.command(post)).toMatchObject({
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
  const first = BountySubmission.hold(POST, start);
  BountySubmission.sending(first);
  expect(BountySubmission.hold(POST, start).id).toBe(first.id);

  const changed = { ...POST, values: { ...POST.values, bountyDollars: "200" } };
  expect(BountySubmission.hold(changed, start).id).not.toBe(first.id);
  expect(BountySubmission.hold(POST, start + HOUR + 1).id).not.toBe(first.id);

  BountySubmission.answered();
  expect(BountySubmission.hold(POST, start).id).not.toBe(first.id);
});
