import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { HiddenSources } from "~/lib/hidden-source";
import { SearchApiKey } from "./search-api-key";
import { verifyShadowCredential } from "./search-shadow-credential";

const parentKey = "fixture-parent",
  sentAtMs = 1_800_000_000_000;
const hidden = HiddenSources.of(["pyp", "pullapart"]);
const mint = (tier: "free" | "lite" | "full") =>
  SearchApiKey.mint({
    tier,
    visitor: "unit-test",
    hidden,
    parentApiKey: parentKey,
    nowMs: sentAtMs,
  }).apiKey;
const verify = (credential: string) =>
  verifyShadowCredential({ credential, parentKey, sentAtMs });
test("attests only the restrictions enforced by an actually minted key", () => {
  expect(verify(mint("free"))).toEqual({
    status: "verified",
    credential: "secured",
    access: "free",
    hiddenSources: hidden.list,
  });
  expect(mint("lite")).toBe(mint("full"));
  expect(verify(mint("full"))).toEqual({
    status: "verified",
    credential: "secured",
    access: "paid",
    hiddenSources: hidden.list,
  });
});
test("rejects expired, pre-issuance, plain, tampered and noncanonical credentials", () => {
  const secured = mint("lite");
  expect(
    verifyShadowCredential({
      credential: secured,
      parentKey,
      sentAtMs: sentAtMs + 900000,
    }).status,
  ).toBe("unverified");
  expect(
    verifyShadowCredential({
      credential: secured,
      parentKey,
      sentAtMs: sentAtMs - 1000,
    }).status,
  ).toBe("unverified");
  expect(
    verifyShadowCredential({
      credential: secured,
      parentKey: "another",
      sentAtMs,
    }).status,
  ).toBe("unverified");
  expect(verify("plain-fallback-key").status).toBe("unverified");
  expect(verify(secured + "!").status).toBe("unverified");
});
test("even signed duplicate, unknown or weaker restrictions cannot establish the grant", () => {
  const paid = Buffer.from(mint("lite"), "base64").toString().slice(64);
  const cases = [
    paid + "&page=0",
    paid + "&page=0&page=0",
    paid + "&another=1",
    paid.replace("restrictIndices=", "restrictIndices=extra,"),
    paid.replace("filters=", "filters=unexpected"),
    paid.replace(/userToken=[a-f\d]+/, "userToken=invalid"),
  ];
  for (const query of cases) {
    const signed = createHmac("sha256", parentKey).update(query).digest("hex");
    expect(verify(Buffer.from(signed + query).toString("base64")).status).toBe(
      "unverified",
    );
  }
});
