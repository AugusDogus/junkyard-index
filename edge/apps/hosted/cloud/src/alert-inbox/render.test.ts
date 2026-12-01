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
});
