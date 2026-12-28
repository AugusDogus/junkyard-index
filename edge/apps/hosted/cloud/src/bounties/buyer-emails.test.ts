import { describe, expect, test } from "bun:test";
import { formatBuyerConfirmationEmail, type BuyerRequestEmailContext } from "./buyer-emails.ts";

const sampleContext: BuyerRequestEmailContext = {
  bountyId: "550e8400-e29b-41d4-a716-446655440000",
  buyerName: "Maya",
  partName: "Passenger headlight",
  yearMin: 2007,
  yearMax: 2007,
  make: "Mercedes",
  model: "C230",
  bountyCents: 12000,
  shippingCents: 3000,
  shippingYards: [
    {
      yardName: "Tilghman's Auto Parts II",
      city: "Williamstown",
      stateAbbr: "NJ",
      source: "urgiis",
      vehicleCount: 2,
      distanceMiles: 24,
      partsHref: "https://tilghmansautoparts.com/used-parts/MERCEDES/MERCEDES_C~CLASS/",
      phone: "(856) 629-6100",
    },
  ],
};

describe("draft buyer confirmation email (unwired)", () => {
  test("formats honest buyer confirmation email with shipping yards and zero em dashes", () => {
    const email = formatBuyerConfirmationEmail(sampleContext);

    expect(email.subject).toBe(
      "Your part request is posted: 2007 Mercedes C230 Passenger headlight",
    );
    expect(email.text).toContain("We don't have many pullers yet, so you may not get an offer.");
    expect(email.text).toContain("Tilghman's Auto Parts II (Williamstown, NJ, 24 mi, 2 cars)");
    expect(email.text).toContain(
      "https://tilghmansautoparts.com/used-parts/MERCEDES/MERCEDES_C~CLASS/",
    );
    expect(email.text).toContain("(856) 629-6100");
    expect(email.text).toContain(
      "https://junkyardindex.com/bounties?bounty=550e8400-e29b-41d4-a716-446655440000",
    );
    expect(email.text).not.toContain("\u2014");
    expect(email.html).not.toContain("\u2014");
  });

  test("falls back to direct search link when no shipping yards match", () => {
    const email = formatBuyerConfirmationEmail({
      ...sampleContext,
      shippingYards: [],
    });

    expect(email.text).toContain("We don't have many pullers yet, so you may not get an offer.");
    expect(email.text).toContain(
      "https://junkyardindex.com/search?q=Mercedes%20C230&minYear=2007&maxYear=2007",
    );
    expect(email.text).not.toContain("\u2014");
    expect(email.html).not.toContain("\u2014");
  });
});
