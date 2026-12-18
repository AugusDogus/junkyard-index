import { describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import {
  broaderVehicleQuery,
  extractInviteFirstName,
  parsePersonalInviteSlug,
  signPersonalInviteSlug,
  signPersonalInviteToken,
  verifyPersonalInviteToken,
} from "./personal-invite.ts";

describe("personal invite token signing and verification", () => {
  const secret = Redacted.make("0123456789abcdef0123456789abcdef");

  test("round-trips valid segment and userId tokens", () => {
    const token = signPersonalInviteToken(1, "qZg4lSPZxDgKZ86YtlW5K048pmVeFLLY", secret);
    expect(verifyPersonalInviteToken(token, secret)).toEqual({
      segment: 1,
      userId: "qZg4lSPZxDgKZ86YtlW5K048pmVeFLLY",
    });
  });

  test("rejects tampered segment, userId, signature, or wrong secret", () => {
    const token = signPersonalInviteToken(2, "qZg4lSPZxDgKZ86YtlW5K048pmVeFLLY", secret);
    expect(verifyPersonalInviteToken(token.replace(/^2\./, "1."), secret)).toBeNull();
    expect(
      verifyPersonalInviteToken(token.slice(0, -1) + (token.endsWith("0") ? "1" : "0"), secret),
    ).toBeNull();
    expect(
      verifyPersonalInviteToken(token, Redacted.make("fedcba9876543210fedcba9876543210")),
    ).toBeNull();
    expect(verifyPersonalInviteToken("not-a-valid-token", secret)).toBeNull();
  });

  test("builds and parses human-friendly personalized slugs", () => {
    const seg1 = signPersonalInviteSlug(
      {
        segment: 1,
        userId: "qZg4lSPZxDgKZ86YtlW5K048pmVeFLLY",
        firstName: "Chazz",
        vehicleLabel: "2012 Toyota Tundra",
      },
      secret,
    );

    expect(seg1).toMatch(/^chazz-2012-toyota-tundra-1[0-9a-f]{7}$/u);
    expect(parsePersonalInviteSlug(seg1)).toEqual({
      namePrefix: "chazz",
      segment: 1,
      sig7: seg1.slice(-7),
    });

    const seg3Zip = signPersonalInviteSlug(
      {
        segment: 3,
        userId: "vf87W93MacduJJncFolBY45VZPDNtd0p",
        firstName: "David",
        zip: "91744",
      },
      secret,
    );

    expect(seg3Zip).toMatch(/^david-91744-3[0-9a-f]{7}$/u);
    expect(parsePersonalInviteSlug(seg3Zip)).toEqual({
      namePrefix: "david",
      segment: 3,
      sig7: seg3Zip.slice(-7),
    });

    const fallback = signPersonalInviteSlug(
      {
        segment: 4,
        userId: "abc1234567890",
        firstName: null,
      },
      secret,
    );

    expect(fallback).toMatch(/^you-4[0-9a-f]{7}$/u);
    expect(parsePersonalInviteSlug(fallback)?.namePrefix).toBeNull();
    expect(parsePersonalInviteSlug("chazz-50123456")).toBeNull();
  });
});

describe("invite name sanitizer", () => {
  test("keeps clean human names and normalizes ALL CAPS and lowercase", () => {
    expect(extractInviteFirstName("Chazz Conino")).toBe("Chazz");
    expect(extractInviteFirstName("ALEJANDRO MEDRANO RAMIREZ")).toBe("Alejandro");
    expect(extractInviteFirstName("jason")).toBe("Jason");
    expect(extractInviteFirstName("Refai ")).toBe("Refai");
  });

  test("falls back to null for handles, initials, businesses, and profanity", () => {
    for (const bad of [
      null,
      "",
      "K M",
      "G",
      "Jayboyiii ",
      "shrimp",
      "BradHam",
      "RSN FARMS",
      "Ayo motors llc",
      "John Doe",
      "VtechSupport",
      "☁˚｡⋆ 𝑠𝑖𝑙𝑘𝑦 ⋆｡˚☁",
      "Fuck u",
      "cursedy49",
    ]) {
      expect(extractInviteFirstName(bad)).toBeNull();
    }
  });
});

describe("broaderVehicleQuery", () => {
  test("strips leading model year when present", () => {
    expect(broaderVehicleQuery("2012 toyota tundra")).toBe("toyota tundra");
    expect(broaderVehicleQuery("2002-2004 volkswagen passat")).toBe("volkswagen passat");
    expect(broaderVehicleQuery("honda insight")).toBeNull();
  });
});
