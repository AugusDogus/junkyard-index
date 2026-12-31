import { expect, test } from "bun:test";
import { decodeRenderAlert, renderInbox, type RenderAlert } from "./render.ts";

const search = {
  searchId: "search-one",
  searchName: "Blue <truck>",
  searchUrl: "https://example.invalid/search?q=truck",
  query: "A&B",
};

const old = {
  id: "1",
  vin: "SAMPLE",
  year: 2002,
  make: "Ford",
  model: "Truck",
  color: "",
  stockNumber: "",
  source: "pyp",
  locationCode: "Y",
  locationName: "Yard",
  locationCity: "City",
  state: "Texas",
  stateAbbr: "TX",
  lat: 0,
  lng: 0,
  distance: null,
  row: "",
  space: "",
  section: "",
  imageUrl: null,
  detailsUrl: "https://parts.example.invalid/truck",
  partsUrl: "",
  pricesUrl: "",
};

const make = (date: string): RenderAlert =>
  decodeRenderAlert(
    JSON.stringify({
      ...search,
      match: { count: 1, previewVehicles: [{ ...old, availableDate: date }] },
    }),
  );

test("reads both versions of the stored arrival date and keeps malformed payload details private", () => {
  const alert = make("2026-11-30");
  expect(alert.match.previewVehicles[0]?.arrivalDate).toEqual({ kind: "yard", date: "2026-11-30" });
  expect(decodeRenderAlert(JSON.stringify(alert))).toEqual(alert);
  expect(make("").match.previewVehicles[0]?.arrivalDate).toEqual({ kind: "unknown" });
  expect(() => decodeRenderAlert('{"private-marker":1}')).toThrow(
    /^Invalid saved search alert payload\.$/u,
  );
});

test("only inbox controls receive unsubscribe URLs and hidden yard links are suppressed", () => {
  const alert = make("2026-11-30");
  const [email] = renderInbox("email", [{ id: "1", payload: alert }], ["pyp"], "group");
  const [discord] = renderInbox("discord", [{ id: "1", payload: alert }], ["pyp"], "group");

  if (!email || email.channel !== "email" || !discord || discord.channel !== "discord")
    throw Error("Expected both inbox channels.");
  expect(email.message.html).toContain("Blue &lt;truck&gt;");
  expect(email.message.html).not.toContain(old.detailsUrl);
  expect(email.message.headers["List-Unsubscribe"]).toMatch(
    /^<https:\/\/test-inbox\.invalid\/api\/unsubscribe\?/u,
  );
  expect(email.message.text).toContain("VIN: SAMPLE");
  expect(discord.message.embeds[1]).toHaveProperty(
    "description",
    "This yard's website is temporarily unavailable. Use the VIN and yard to identify this vehicle.",
  );
  expect(JSON.stringify(discord)).not.toContain(old.detailsUrl);
  expect(renderInbox("email", [], [], "group")).toEqual([]);
  expect(renderInbox("discord", [], [], "group")).toEqual([]);
  expect(email.message.html).not.toContain("Headed to the yard?");
  expect(email.message.text).not.toContain("Headed to the yard?");
});

test("a queued alert with a URG sold page links to the vehicle's model page with stock guidance", () => {
  const stored = "https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017";
  const working = "https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212";

  const payload = decodeRenderAlert(
    JSON.stringify({
      ...search,
      match: {
        count: 1,
        previewVehicles: [
          {
            ...old,
            source: "urgiis",
            locationCode: "tilghmans",
            stockNumber: "UI0212",
            detailsUrl: stored,
            availableDate: "2026-11-30",
          },
        ],
      },
    }),
  );

  const [email] = renderInbox("email", [{ id: "1", payload }], [], "group");
  const [discord] = renderInbox("discord", [{ id: "1", payload }], [], "group");

  if (!email || email.channel !== "email" || !discord || discord.channel !== "discord")
    throw Error("Expected both inbox channels.");

  for (const text of [email.message.html, email.message.text, JSON.stringify(discord)]) {
    expect(text).toContain(working);
    expect(text).not.toContain(stored);
    expect(text).toContain("View model list");
    expect(text).toContain("UI0212");
    expect(text).toContain("Look for stock #UI0212 on the page.");
  }

  expect(email.message.text).toContain("Stock: UI0212");
  expect(discord.message.embeds[1]?.fields).toContainEqual({
    name: "Stock",
    value: "UI0212",
    inline: true,
  });

  // Verified-200 URG host keeps its direct car URL without the fallback note.
  const direct = "https://eagleautopart.com/parts/FORD/FORD_F150_PICKUP/GI7681/2018";

  const directPayload = decodeRenderAlert(
    JSON.stringify({
      ...search,
      match: {
        count: 1,
        previewVehicles: [
          {
            ...old,
            source: "urgiis",
            locationCode: "eagle-martinsburg",
            stockNumber: "GI7681",
            detailsUrl: direct,
            availableDate: "2026-11-30",
          },
        ],
      },
    }),
  );

  const [directEmail] = renderInbox("email", [{ id: "2", payload: directPayload }], [], "group");

  if (!directEmail || directEmail.channel !== "email") throw Error("Expected email.");
  expect(directEmail.message.html).toContain(direct);
  expect(directEmail.message.text).toContain("Stock: GI7681");
  expect(directEmail.message.text).not.toContain("View model list");
});

test("email digest renders a quiet 1-line nearby bounty footer using net puller payout", () => {
  const alert = make("2026-11-30");

  const [zero] = renderInbox("email", [{ id: "1", payload: alert }], [], "group", {
    origin: "https://junkyardindex.com",
    unsubscribeKey: "k".repeat(32),
    accountId: "user-1",
    nearbyBounties: {
      count: 0,
      maxBountyCents: 0,
      maxPullerPayoutCents: 0,
      topBounty: null,
      zip: "60448",
      radiusMiles: 60,
    },
  });

  if (!zero || zero.channel !== "email") throw Error("Expected email.");
  expect(zero.message.html).not.toContain("Headed to the yard?");
  expect(zero.message.text).not.toContain("Headed to the yard?");

  const [single] = renderInbox("email", [{ id: "1", payload: alert }], [], "group", {
    origin: "https://junkyardindex.com",
    unsubscribeKey: "k".repeat(32),
    accountId: "user-1",
    nearbyBounties: {
      count: 1,
      maxBountyCents: 10000,
      maxPullerPayoutCents: 8500,
      topBounty: {
        id: "a527b213-5fd6-4e98-85c5-ccc5e72081ca",
        yearMin: 2006,
        yearMax: 2006,
        make: "Subaru",
        model: "B9 Tribeca",
        bountyCents: 10000,
        pullerPayoutCents: 8500,
      },
      zip: "18202",
      radiusMiles: 60,
    },
  });

  if (!single || single.channel !== "email") throw Error("Expected email.");
  expect(single.message.text).toContain(
    "Headed to the yard? $85 puller payout near you (2006 Subaru B9 Tribeca) · View bounty https://junkyardindex.com/bounties?bounty=a527b213-5fd6-4e98-85c5-ccc5e72081ca&zip=18202&radius=60",
  );
  expect(single.message.text).not.toContain("$100");
  expect(single.message.html.indexOf("Headed to the yard?")).toBeLessThan(
    single.message.html.indexOf("<hr"),
  );

  const [multiple] = renderInbox("email", [{ id: "1", payload: alert }], [], "group", {
    origin: "https://junkyardindex.com",
    unsubscribeKey: "k".repeat(32),
    accountId: "user-1",
    nearbyBounties: {
      count: 2,
      maxBountyCents: 10000,
      maxPullerPayoutCents: 8500,
      topBounty: {
        id: "64a3c260-812a-4307-894c-eb4a8cf0c429",
        yearMin: 2000,
        yearMax: 2005,
        make: "Ford",
        model: "Mustang",
        bountyCents: 10000,
        pullerPayoutCents: 8500,
      },
      zip: "60448",
      radiusMiles: 60,
    },
  });

  if (!multiple || multiple.channel !== "email") throw Error("Expected email.");
  expect(multiple.message.text).toContain(
    "Headed to the yard? 2 open pulls near you (up to $85 puller payout) · View bounties https://junkyardindex.com/bounties?zip=60448&radius=60",
  );
  expect(multiple.message.text).not.toContain("$100");

  const [legacyFallback] = renderInbox("email", [{ id: "1", payload: alert }], [], "group", {
    origin: "https://junkyardindex.com",
    unsubscribeKey: "k".repeat(32),
    accountId: "user-1",
    nearbyBounties: {
      count: 1,
      maxBountyCents: 10000,
      topBounty: {
        id: "a527b213-5fd6-4e98-85c5-ccc5e72081ca",
        yearMin: 2006,
        yearMax: 2006,
        make: "Subaru",
        model: "B9 Tribeca",
        bountyCents: 10000,
      },
      zip: "18202",
      radiusMiles: 60,
    },
  });

  if (!legacyFallback || legacyFallback.channel !== "email") throw Error("Expected email.");
  expect(legacyFallback.message.text).toContain(
    "Headed to the yard? $100 puller payout near you (2006 Subaru B9 Tribeca) · View bounty",
  );
});

test("email and Discord alerts render Last checked <Mon D> for stale yards and suppress per-yard hidden links", () => {
  const payload = decodeRenderAlert(
    JSON.stringify({
      ...search,
      match: {
        count: 1,
        previewVehicles: [
          {
            ...old,
            source: "urgiis",
            locationCode: "norbs",
            locationName: "Norb's Auto Salvage",
            arrivalDate: { kind: "yard", date: "2026-12-13" },
            yardConfirmedAt: Date.UTC(2026, 11, 13, 12, 13, 17),
          },
        ],
      },
    }),
  );

  const [email] = renderInbox("email", [{ id: "1", payload }], [], "group");
  const [discord] = renderInbox("discord", [{ id: "1", payload }], [], "group");

  if (!email || email.channel !== "email" || !discord || discord.channel !== "discord")
    throw Error("Expected both inbox channels.");

  expect(email.message.html).toContain("Last checked Dec 13");
  expect(email.message.text).toContain("Last checked Dec 13");
  expect(JSON.stringify(discord)).toContain("Last checked Dec 13");

  const [hiddenEmail] = renderInbox("email", [{ id: "1", payload }], [], "group", undefined, [
    { source: "urgiis", code: "norbs" },
  ]);

  if (!hiddenEmail || hiddenEmail.channel !== "email") throw Error("Expected email.");
  expect(hiddenEmail.message.html).not.toContain(old.detailsUrl);
  expect(hiddenEmail.message.text).toContain("This yard's website is temporarily unavailable.");
});

test("10-car daily alert with long names, missing photos, and XSS stays well under Gmail 102 KB cap", () => {
  const xss = `<script>alert("x" & 'y')</script>`;

  const payload = decodeRenderAlert(
    JSON.stringify({
      searchId: "search-ten",
      searchName: `Long Search ${xss} for Heavy-Duty 4WD Crew Cab Trucks`,
      searchUrl: "https://junkyardindex.com/search?q=Ford+F-150",
      query: `F-150 ${xss}`,
      match: {
        count: 14,
        previewVehicles: Array.from({ length: 10 }, (_, index) => ({
          ...old,
          id: `v-${index}`,
          vin: `1FTFW1ET0DFC0000${index}`,
          year: 2011 + index,
          make: "Ford",
          model: "F-150",
          trim: `XLT SuperCrew 4WD Long Bed ${index === 0 ? xss : ""}`.trim(),
          color: "Oxford White",
          stockNumber: `STK2600${index}`,
          locationName: `International Self-Service Auto Salvage Supercenter #${index + 1}`,
          locationCity: "Rancho Cordova",
          state: "California",
          stateAbbr: "CA",
          row: String(14 + index),
          space: String(2 + index),
          imageUrl: index % 2 === 0 ? null : `https://photos.junkyardindex.com/sample/${index}.jpg`,
          detailsUrl: `https://yard.example.invalid/car/${index}`,
          availableDate: "2026-12-30",
          yardConfirmedAt: Date.UTC(2026, 11, 30, 12, 0, 0),
        })),
      },
    }),
  );

  const [email] = renderInbox("email", [{ id: "1", payload }], [], "group-10", {
    origin: "https://junkyardindex.com",
    unsubscribeKey: "k".repeat(32),
    accountId: "user-10",
    nearbyBounties: {
      count: 2,
      maxBountyCents: 12000,
      maxPullerPayoutCents: 10200,
      topBounty: null,
      zip: "95670",
      radiusMiles: 60,
    },
  });

  if (!email || email.channel !== "email") throw Error("Expected email.");

  const html = email.message.html;
  expect(Buffer.byteLength(html, "utf8")).toBeLessThan(102_400);
  expect(html).toContain("https://junkyardindex.com/icon.png");
  expect(html).toContain("View results");
  expect(html).toContain("No image");
  expect(html).toContain("Row 14, Space 2");
  expect(html).toContain("Available: Dec 30, 2026");
  expect(html).toContain("Last checked Dec 30");
  expect(html).toContain("Stock: STK26000");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;");
  expect(html).not.toContain("\u2014");
  expect(email.message.headers["List-Unsubscribe"]).toMatch(
    /^<https:\/\/junkyardindex\.com\/api\/unsubscribe\?id=search-ten&token=[0-9a-f]{64}>$/u,
  );
  expect(email.message.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
});

test("empty yard name omits blank plain-text gaps and no-VIN fallback avoids repeating Stock #", () => {
  const payload = decodeRenderAlert(
    JSON.stringify({
      ...search,
      match: {
        count: 1,
        previewVehicles: [
          {
            ...old,
            vin: "",
            stockNumber: "123",
            row: "4",
            locationName: "",
            availableDate: "2026-11-30",
          },
        ],
      },
    }),
  );

  const [email] = renderInbox("email", [{ id: "1", payload }], ["pyp"], "group");

  if (!email || email.channel !== "email") throw Error("Expected email.");

  expect(email.message.text).not.toContain("\n\n\n");
  expect(email.message.text).toContain("Stock #123 / Row 4");
  expect(email.message.html).toContain(">Stock #123 / Row 4</code>");
  expect(email.message.html).not.toContain("Stock # / Row:");
});
