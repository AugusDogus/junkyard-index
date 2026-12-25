import type { MapYard } from "@junkyard-index/inventory/landing-page";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { yardsFile } from "../../content/yards-file.ts";
import { downloadYards } from "./home-yards.ts";

const yard: MapYard = {
  source: "row52",
  code: "example",
  name: "Example <Yard> & Sons",
  city: "Calgary",
  state: "AB",
  lat: 51.02,
  lng: -113.95,
  address: null,
  phone: null,
  email: null,
  vehicleCount: 47,
  path: { href: "/junkyards/alberta/example" },
  website: { href: "https://example.test/", kind: "yard" },
};

const fetchMock = spyOn(globalThis, "fetch");

afterEach(() => fetchMock.mockReset());

afterAll(() => fetchMock.mockRestore());

test("the yard file is named by its content", () => {
  const file = yardsFile([yard]);
  expect(file.path).toMatch(/^\/_astro\/yards\.[a-zA-Z0-9_-]{8}\.js$/u);
  expect(yardsFile([yard]).path).toBe(file.path);
  expect(yardsFile([{ ...yard, vehicleCount: 48 }]).path).not.toBe(file.path);
});

test("the yard download outlasts dropped, failed and unreadable responses", async () => {
  const { path, body } = yardsFile([yard]);
  const waits: number[] = [];
  fetchMock
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("<html>Sign in to this network</html>"))
    .mockResolvedValueOnce(new Response(body));

  const yards = await downloadYards(path, (delay) => {
    waits.push(delay);

    return Promise.resolve();
  });

  expect(yards).toEqual([yard]);
  expect(waits).toEqual([1000, 2000, 4000]);
  expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([path, path, path, path]);
});
