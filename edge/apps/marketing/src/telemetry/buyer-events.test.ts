import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { BuyerEvent } from "./buyer-events.ts";
import {
  clearPendingDiscordSignup,
  holdPendingDiscordSignIn,
  holdPendingDiscordSignup,
  peekPendingDiscordSignup,
} from "./record-buyer-event.ts";

const decodeStrict = Schema.decodeUnknownOption(BuyerEvent, { onExcessProperty: "error" });

function memoryStorage() {
  const store = new Map<string, string>();

  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

describe("bounty and sign-in telemetry schemas", () => {
  test("accepts zero-PII bounty_posted, bounty_offer_sent, and sign_in_completed payloads", () => {
    expect(
      Option.isSome(
        decodeStrict({
          event: "bounty_posted",
          properties: {
            delivery_preference: "ship_to_me",
            bounty_cents: 17500,
            shipping_cents: 3500,
            has_preferred_yard: true,
            has_reference_vin: false,
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "bounty_offer_sent",
          properties: {
            offer_cents: 15000,
            shipping_cents: 3500,
            is_update: false,
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "sign_in_completed",
          properties: {
            method: "discord",
            source: "inline_modal",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "quick_save_card_shown",
          properties: {
            source: "checkout_return",
            has_query: true,
            has_filters: true,
            discord_ready: false,
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "quick_save_card_dismissed",
          properties: {
            source: "first_save",
            had_failure: false,
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "quick_save_card_edit_clicked",
          properties: {
            source: "checkout_return",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "shipping_yards_shown",
          properties: {
            surface: "post_dialog",
            yard_count: 3,
            has_zip: true,
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isSome(
        decodeStrict({
          event: "shipping_yard_clicked",
          properties: {
            surface: "open_bounty",
            action: "parts_link",
            source: "hollanderstores",
            rank: 1,
          },
        }),
      ),
    ).toBe(true);
  });

  test("rejects excess PII fields such as VINs, ZIPs, names, emails, or free text", () => {
    expect(
      Option.isNone(
        decodeStrict({
          event: "quick_save_card_shown",
          properties: {
            source: "checkout_return",
            has_query: true,
            has_filters: true,
            discord_ready: false,
            query: "2006 Honda Civic",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "quick_save_card_shown",
          properties: {
            source: "checkout_return",
            has_query: true,
            has_filters: true,
            discord_ready: false,
            zip: "78701",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "quick_save_card_dismissed",
          properties: {
            source: "first_save",
            had_failure: false,
            location: "Austin, TX",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "quick_save_card_edit_clicked",
          properties: {
            source: "checkout_return",
            name: "Pontiac G6",
          },
        }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeStrict({
          event: "bounty_posted",
          properties: {
            delivery_preference: "ship_to_me",
            bounty_cents: 17500,
            shipping_cents: 3500,
            has_preferred_yard: true,
            has_reference_vin: true,
            vin: "1HGCM82633A004352",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "bounty_offer_sent",
          properties: {
            offer_cents: 15000,
            shipping_cents: 3500,
            is_update: false,
            yard: "Pick-n-Pull Stockton",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "sign_in_completed",
          properties: {
            method: "email",
            source: "auth_page",
            email: "buyer@example.com",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "shipping_yards_shown",
          properties: {
            surface: "post_dialog",
            yard_count: 2,
            has_zip: true,
            zip: "78701",
          },
        }),
      ),
    ).toBe(true);

    expect(
      Option.isNone(
        decodeStrict({
          event: "shipping_yard_clicked",
          properties: {
            surface: "open_bounty",
            action: "phone",
            source: "urgiis",
            rank: 1,
            yard_name: "Tilghman's Auto Parts II",
          },
        }),
      ),
    ).toBe(true);
  });

  test("stores pending Discord sign-in separately from Discord sign-up", () => {
    const storage = memoryStorage();
    const now = 1_700_000_000_000;

    expect(holdPendingDiscordSignIn({ source: "inline_modal" }, now, () => storage)).toBe(true);
    expect(peekPendingDiscordSignup(now + 1000, () => storage)).toEqual({
      mode: "sign-in",
      hasTrialIntent: false,
      source: "inline_modal",
      at: now,
    });

    clearPendingDiscordSignup(() => storage);
    expect(peekPendingDiscordSignup(now + 2000, () => storage)).toBeNull();

    expect(
      holdPendingDiscordSignup({ hasTrialIntent: true, source: "auth_page" }, now, () => storage),
    ).toBe(true);
    expect(peekPendingDiscordSignup(now + 3000, () => storage)).toEqual({
      hasTrialIntent: true,
      source: "auth_page",
      at: now,
    });
  });
});
