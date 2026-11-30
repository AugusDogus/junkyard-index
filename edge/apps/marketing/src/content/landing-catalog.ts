import { LandingPage } from "@junkyard-index/inventory/landing-page";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export async function readLandingCatalog() {
  const input = process.env.LANDING_CATALOG_SHA256;

  if (input === undefined) return null;

  const digest = Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)))(
    input,
  );

  const body = await readFile(".astro/" + digest + ".json", "utf8");

  if (createHash("sha256").update(body).digest("hex") !== digest)
    throw new Error("Landing inventory checksum differs. Rebuild the verified site input.");

  return Schema.decodeUnknownSync(Schema.fromJsonString(LandingPage))(body);
}
