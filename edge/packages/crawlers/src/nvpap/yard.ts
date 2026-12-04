import { Schema } from "effect";

export const NVPAP_ORIGIN = "https://nvpap.com";

export const NVPAP_YARDS = [
  {
    code: "1074",
    name: "Nevada Pic-A-Part North Las Vegas",
    city: "North Las Vegas",
    address: "5100 N. Lamb Blvd. #5",
    postalCode: "89115",
    phone: "+1-702-643-1776",
    lat: 36.2527229,
    lng: -115.0794377,
  },
  {
    code: "1075",
    name: "Nevada Pic-A-Part Henderson",
    city: "Henderson",
    address: "110 W. Rolly Str.",
    postalCode: "89011",
    phone: "+1-702-565-1414",
    lat: 36.0565206,
    lng: -115.0027763,
  },
] as const;

export type NvpapYard = (typeof NVPAP_YARDS)[number];

export type NvpapYardCode = NvpapYard["code"];

export function nvpapInventoryUrl(code: NvpapYardCode) {
  return (
    NVPAP_ORIGIN +
    "/part-interchange.html?p=" +
    btoa(JSON.stringify([Number(code), 1, "-2", -1, -1, -1]))
  );
}

const department = Schema.Struct({
  telephone: Schema.String,
  address: Schema.Struct({
    streetAddress: Schema.String,
    addressLocality: Schema.String,
    addressRegion: Schema.Literal("NV"),
    postalCode: Schema.String,
    addressCountry: Schema.Literal("US"),
  }),
});

const directory = Schema.fromJsonString(
  Schema.Struct({
    department: Schema.Array(department).check(Schema.isMinLength(2), Schema.isMaxLength(2)),
  }),
);

export function verifyNvpapContact(html: string) {
  if (html.length > 500_000 || !/<\/html>\s*$/i.test(html))
    throw Error("Nevada contact page is oversized or truncated.");
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  const script = scripts[0]?.[1];

  if (scripts.length !== 1 || !script)
    throw Error("Nevada contact directory is missing or ambiguous.");
  const data = Schema.decodeUnknownSync(directory)(script);

  for (const yard of NVPAP_YARDS) {
    const matches = data.department.filter((entry) => entry.address.streetAddress === yard.address);
    const entry = matches[0];

    if (
      matches.length !== 1 ||
      !entry ||
      entry.address.addressLocality !== yard.city ||
      entry.address.postalCode !== yard.postalCode ||
      entry.telephone !== yard.phone
    )
      throw Error("Nevada contact identity changed for yard " + yard.code + ".");
  }
}
