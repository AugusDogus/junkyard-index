import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ShippingHelp } from "./freight-note.tsx";

const help = (large: boolean, preference: "ship_to_me" | "local_pickup" | "either") =>
  renderToStaticMarkup(
    <ShippingHelp id="help" large={large} preference={preference} onChange={() => {}} />,
  );

test("only a big part that ships gets the word about freight, in place of the parcel price", () => {
  for (const preference of ["ship_to_me", "either"] as const) {
    expect(help(true, preference)).toContain("ship by freight");
    expect(help(true, preference)).not.toContain("$");
    expect(help(false, preference)).toContain("Usually $15 to $75");
    expect(help(false, preference)).not.toContain("freight");
  }

  expect(help(true, "local_pickup")).not.toContain("freight");
});

test("pickup is offered only to someone who asked for shipping alone", () => {
  expect(help(true, "ship_to_me")).toContain("Allow pickup too");

  for (const other of [help(true, "either"), help(true, "local_pickup"), help(false, "ship_to_me")])
    expect(other).not.toContain("<button");
});
