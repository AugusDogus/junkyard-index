import { Option, Schema } from "effect";
import type { BuyerEvent } from "./buyer-events.ts";

const PENDING_DISCORD_SIGNUP_KEY = "junkyard-index:pending-discord-signup";
const PENDING_DISCORD_SIGNUP_TTL_MS = 15 * 60 * 1000;

const PendingDiscordSignup = Schema.fromJsonString(
  Schema.Struct({
    mode: Schema.optionalKey(Schema.Literals(["sign-up", "sign-in"])),
    hasTrialIntent: Schema.Boolean,
    source: Schema.Literals(["auth_page", "inline_modal"]),
    at: Schema.Natural,
  }),
);

const decodePendingDiscordSignup = Schema.decodeUnknownOption(PendingDiscordSignup, {
  onExcessProperty: "error",
});

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const defaultStorage = (): PendingStorage => sessionStorage;

export function recordBuyerEvent(detail: BuyerEvent) {
  window.dispatchEvent(new CustomEvent("analytics:capture", { detail }));
}

export function holdPendingDiscordSignup(
  input: {
    readonly hasTrialIntent: boolean;
    readonly source: "auth_page" | "inline_modal";
  },
  now = Date.now(),
  storage = defaultStorage,
): boolean {
  try {
    storage().setItem(
      PENDING_DISCORD_SIGNUP_KEY,
      JSON.stringify({
        mode: "sign-up",
        hasTrialIntent: input.hasTrialIntent,
        source: input.source,
        at: now,
      }),
    );

    return true;
  } catch {
    return false;
  }
}

export function holdPendingDiscordSignIn(
  input: {
    readonly source: "auth_page" | "inline_modal";
  },
  now = Date.now(),
  storage = defaultStorage,
): boolean {
  try {
    storage().setItem(
      PENDING_DISCORD_SIGNUP_KEY,
      JSON.stringify({
        mode: "sign-in",
        hasTrialIntent: false,
        source: input.source,
        at: now,
      }),
    );

    return true;
  } catch {
    return false;
  }
}

export function peekPendingDiscordSignup(
  now = Date.now(),
  storage = defaultStorage,
): typeof PendingDiscordSignup.Type | null {
  try {
    const raw = storage().getItem(PENDING_DISCORD_SIGNUP_KEY);

    if (!raw) return null;

    const decoded = decodePendingDiscordSignup(raw);

    if (
      Option.isNone(decoded) ||
      now < decoded.value.at ||
      now - decoded.value.at > PENDING_DISCORD_SIGNUP_TTL_MS
    ) {
      storage().removeItem(PENDING_DISCORD_SIGNUP_KEY);

      return null;
    }

    return decoded.value;
  } catch {
    return null;
  }
}

export function clearPendingDiscordSignup(storage = defaultStorage): void {
  try {
    storage().removeItem(PENDING_DISCORD_SIGNUP_KEY);
  } catch {
    // Ignore storage access errors.
  }
}
