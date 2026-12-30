import { BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { changedTerms } from "./current-terms.tsx";
import { termsOf, TermsTotal, validateTerms, type TermsDraft } from "./terms-fields.tsx";

const draft = (over: Partial<TermsDraft> = {}): TermsDraft => ({
  deliveryPreference: "ship_to_me",
  bountyDollars: "120",
  shippingDollars: "35",
  ...over,
});

test("the form accepts exactly the amounts the server does, for posting and for changing", () => {
  const vehicle = { partName: "Hood", yearMin: 2016, yearMax: 2018, make: "BMW", model: "330i" };
  const id = "11111111-1111-4111-8111-111111111111";

  for (const [bountyDollars, shippingDollars, ok] of [
    ["25", "0", true],
    ["24.99", "0", false],
    ["5000", "2000", true],
    ["5000.01", "0", false],
    ["100", "2000.01", false],
  ] as const) {
    const typed = draft({ bountyDollars, shippingDollars });
    expect(validateTerms(typed).length === 0).toBe(ok);

    for (const command of [
      { action: "create_bounty", destinationZip: "78701", ...vehicle, ...termsOf(typed) },
      { action: "change_terms", bountyId: id, ...termsOf(typed), seenTerms: termsOf(draft()) },
    ])
      expect(Option.isSome(Schema.decodeUnknownOption(BountyCommand)(command))).toBe(ok);
  }
});

test("an empty or negative amount is named, and a pickup needs no shipping", () => {
  const fields = (over: Partial<TermsDraft>) =>
    validateTerms(draft(over)).map(({ field }) => field);

  expect(fields({ bountyDollars: "", shippingDollars: "-1" })).toEqual([
    "bountyDollars",
    "shippingDollars",
  ]);
  expect(fields({ shippingDollars: "" })).toEqual(["shippingDollars"]);
  expect(fields({ shippingDollars: "", deliveryPreference: "local_pickup" })).toEqual([]);
  expect(termsOf(draft({ deliveryPreference: "local_pickup" })).shippingCents).toBe(0);
});

test("the total names the fee and leaves shipping out of a pickup", () => {
  const total = (over: Partial<TermsDraft>) =>
    renderToStaticMarkup(<TermsTotal draft={draft(over)} />);

  expect(total({})).toContain("$155");
  expect(total({})).toContain("15% fee");
  expect(total({ deliveryPreference: "local_pickup" })).toContain("$120");
  expect(total({ bountyDollars: "10" })).toBe("");
});

test("a puller reads only the terms that changed, with what they were", () => {
  const before = termsOf(draft());
  expect(changedTerms(before, before)).toEqual([]);
  expect(
    changedTerms(
      before,
      termsOf(draft({ deliveryPreference: "local_pickup", bountyDollars: "150" })),
    ),
  ).toEqual([
    "Delivery: Local pickup (was Ship to buyer)",
    "Pull bounty: $150 (was $120)",
    "Shipping: $0 (was $35)",
  ]);
});
