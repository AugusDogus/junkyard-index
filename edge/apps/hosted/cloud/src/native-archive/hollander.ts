import { HOLLANDER_YARDS, usesHollanderPaging } from "@junkyard-index/crawlers/hollander-yards";
import { sha256 } from "./body.ts";
import { type NativeAttempt } from "./contract.ts";

const card = sha256("hdnChangeDisplay=card");
const limit = 16 * 1024 * 1024;

function hollanderCardTarget(a: NativeAttempt) {
  const [code] = a.localYards;
  const yard = HOLLANDER_YARDS.find((y) => y.code === code);

  if (
    !yard ||
    usesHollanderPaging(yard) ||
    a.source !== "hollanderstores" ||
    a.localYards.length !== 1 ||
    a.method !== "POST" ||
    a.url !== yard.websiteUrl + "VehicleDealerSearch" ||
    a.requestBodySha256 !== card
  )
    return null;

  return yard;
}

const hollanderLogicalKey = (phase: "opening" | "closing", code: string) =>
  sha256(JSON.stringify(["hollanderstores", phase, code, 1]));

export function hollanderCardPolicy(a: NativeAttempt) {
  const yard = hollanderCardTarget(a);

  if (
    !yard ||
    (a.logicalKeySha256 !== hollanderLogicalKey("opening", yard.code) &&
      a.logicalKeySha256 !== hollanderLogicalKey("closing", yard.code))
  )
    return null;

  // The native document table in migration 35 has a 16 MiB storage limit.
  return { media: ["text/html"], limit, retain: true, optional404: false };
}
