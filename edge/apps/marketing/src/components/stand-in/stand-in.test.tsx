import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { artFor, drawingFor, modelDrawings } from "./catalog.ts";
import { fetchArt } from "./load-art.ts";
import { paintFor } from "./paint.ts";
import { picture, type StandInCar } from "./picture.ts";
import { seasonFor } from "./scene.ts";
import { StandIn } from "./StandIn.tsx";

const car: StandInCar = {
  id: "1FMCU93138KD92008",
  drawing: "ford_escape-2008",
  body: "suv",
  color: "RED",
  yard: "harrys:hazle-township",
  state: "PA",
  arrival: "2026-12-23",
};

const seeds = Array.from({ length: 200 }, (_, i) => i * 7919);

const seasons = (state: string, arrival: string | null) =>
  new Set(seeds.map((seed) => seasonFor(arrival, state, seed)));

test("a car gets its model and generation, then its body type, then the cover", () => {
  const f150 = { make: "Ford", model: "F-150", year: 2010 };

  expect(drawingFor({ ...f150, body: "crew" })).toBe("ford_f150-2009");
  // The drawing is a crew cab, so another cab gets the standard pickup.
  expect(drawingFor({ ...f150, body: "pickup" })).toBe("pickup");
  expect(drawingFor({ ...f150, year: 2015, body: "crew" })).toBe("crew");
  expect(drawingFor({ ...f150, year: 1997, body: "pickup" })).toBe("ford_f150-1997");
  expect(drawingFor({ make: "Honda", model: "Accord", year: 2005, body: "coupe" })).toBe("coupe");
  expect(drawingFor({ make: "Ford", model: "Explorer", year: 2003, body: null })).toBe("covered");
});

test("no two drawings claim the same car", () => {
  for (const { id, drawing } of modelDrawings) {
    const [first, last] = drawing.years;

    expect(first).toBeLessThanOrEqual(last);

    for (const other of modelDrawings) {
      if (other.id === id || other.id.split("_")[0] !== id.split("_")[0]) continue;

      if (other.drawing.body !== drawing.body) continue;

      if (other.drawing.model.source !== drawing.model.source) continue;
      const [from, to] = other.drawing.years;

      expect(from > last || to < first).toBe(true);
    }
  }
});

test("every drawing is complete, wordless, and the same when loaded alone", async () => {
  const ids = modelDrawings.map(({ id }) => id);
  const page: Readonly<Record<string, string>> = artFor([...ids, "covered", "semi", "motorcycle"]);

  for (const [name, art] of Object.entries(page)) {
    expect(art).not.toMatch(/NaN|undefined|null|<text/u);

    if (name === "base") continue;
    expect(art).toStartWith(`<g id="si-${name}">`);
    expect(await fetchArt(name)).toBe(art);
  }

  expect(await fetchArt("ford_model-t")).toBeNull();
});

test("a picture depends only on its car", () => {
  expect(picture(car, "card")).toEqual(picture({ ...car }, "card"));
  expect(picture(car, "card").markup).not.toBe(
    picture({ ...car, id: "1FMCU93158KA44663" }, "card").markup,
  );
});

test("cars from one yard share its fence and landscape", () => {
  const place = (id: string) =>
    picture({ ...car, id }, "card").markup.match(/si-f-\w+|si-h-\w+|data-fence="\d"/gu);

  expect(place("a")).toEqual(place("b"));
});

test("the words are for screen readers, and shown where they are big enough to read", () => {
  const card = renderToStaticMarkup(<StandIn car={car} />);
  const row = renderToStaticMarkup(<StandIn car={car} size="thumb" />);
  const name = "No photo from the yard. Drawing of a red SUV, not the actual vehicle.";

  expect(card).toContain(`aria-label="${name}"`);
  expect(row).toContain(`aria-label="${name}"`);
  expect(card).toContain(">No photo from the yard</span>");
  expect(row).not.toContain(">No photo from the yard</span>");
  expect(picture({ ...car, body: null, drawing: "covered" }, "card").label).toBe(
    "No photo from the yard. Drawing of a covered car.",
  );
});

test("page text never reaches the markup", () => {
  const hostile = '"><script>alert(1)</script>';
  const { markup } = picture({ ...car, id: hostile, color: hostile, yard: hostile }, "card");

  expect(markup).not.toContain("script");
});

test("snow lies only where and when it usually snows", () => {
  for (const state of ["FL", "TX", "CA", "AZ", "GA", "HI"])
    for (const month of ["01", "02", "12"])
      expect(seasons(state, `2026-${month}-15`)).not.toContain("snow");

  expect(seasons("PA", "2026-01-15")).toEqual(new Set(["snow", "winter"]));
  expect(seasons("MN", "2026-03-15")).toContain("snow");
  expect(seasons("VA", "2026-12-15")).not.toContain("snow");
  expect(seasons("PA", "2026-07-15")).toEqual(new Set(["summer"]));
  expect(seasons("PA", "2026-10-15")).toEqual(new Set(["autumn"]));
  expect(seasons("MN", null)).not.toContain("snow");
});

test("a yard's color text gives the color it names", () => {
  const expected = {
    Titanium: "gray",
    "Titanium Silver": "silver",
    "Crystal Black Pearl": "black",
    "Obsidian Blue Pearl": "blue",
    "Red Pearl": "red",
    "Black Sand Pearl": "black",
    "Champagne Silver Metallic": "silver",
    Pearl: "white",
    "Still Night Pearl": null,
    BLK: "black",
    "Silver/Tan": "silver",
    "Purple/Plum": "purple",
    "Drk Blue": "dark blue",
    "Blue, Dark": "dark blue",
    "Amazon Dark Gray": "charcoal",
    "Midnight Silver Metallic": "silver",
    "Silver (paint code: ,4dr,prod)": "silver",
    "Desc: Red -------U-- -; Stn cm: 1014; Status: 1; Mfr: GM Trucks": "red",
    Tan: "tan",
    Primer: null,
    Burned: null,
    Unknown: null,
    "": null,
  } satisfies Readonly<Record<string, string | null>>;

  for (const [text, name] of Object.entries(expected))
    expect([text, paintFor(text)?.name ?? null]).toEqual([text, name]);
});
