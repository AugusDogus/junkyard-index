import {
  BountyBoardState,
  BountyHandoff,
  BountyShippingYard,
  PayoutStatus,
  type BountyCommand,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Option, Result, Schema } from "effect";
import { shrinkPhoto } from "../yard-os/photo-compress.ts";

const decodeBoard = Schema.decodeUnknownOption(BountyBoardState);

const MutateOk = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  refund: Schema.optionalKey(Schema.Literals(["none", "refunded", "pending"])),
});

const ApiError = Schema.Struct({ error: Schema.NonEmptyString });
const UploadOk = Schema.Struct({ url: Schema.NonEmptyString });

const ConnectUnavailable = Schema.Struct({
  unavailable: Schema.Literal(true),
  message: Schema.NonEmptyString,
});

const SyncOk = Schema.Struct({ payoutStatus: PayoutStatus });
const ReleaseOk = Schema.Struct({ transferId: Schema.NonEmptyString });

const ZipPlace = Schema.Struct({
  lat: Schema.Finite,
  lng: Schema.Finite,
  label: Schema.String,
});

const ShippingYardsPayload = Schema.Struct({
  yards: Schema.Array(BountyShippingYard),
});

export const loadBountyBoard = createIsomorphicFn()
  .server(async (search: string): Promise<BountyBoardState | null> => {
    const apiFetch = getGlobalStartContext()?.apiFetch;

    if (!apiFetch) return null;

    try {
      const response = await apiFetch("/api/bounties" + search, { redirect: "manual" });

      if (!response.ok) return null;
      const parsed = decodeBoard(await response.json());

      return Option.isSome(parsed) ? parsed.value : null;
    } catch {
      return null;
    }
  })
  .client(async (search: string): Promise<BountyBoardState | null> => {
    try {
      const response = await fetch("/api/bounties" + search, {
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });

      if (!response.ok) return null;
      const parsed = decodeBoard(await response.json());

      return Option.isSome(parsed) ? parsed.value : null;
    } catch {
      return null;
    }
  });

export async function sendBountyCommand(command: BountyCommand): Promise<
  | {
      readonly ok: true;
      readonly id: string;
      readonly status: string;
      readonly refund: "none" | "refunded" | "pending";
    }
  | {
      readonly ok: false;
      readonly error: string;
      /** False when the server may have acted without us hearing back. */
      readonly answered: boolean;
    }
> {
  try {
    const response = await fetch("/api/bounties", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(command),
    });

    const wire: unknown = await response.json();

    if (response.ok) {
      const ok = Schema.decodeUnknownResult(MutateOk)(wire);

      if (Result.isSuccess(ok))
        return {
          ok: true,
          id: ok.success.id,
          status: ok.success.status,
          refund: ok.success.refund ?? "none",
        };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Action failed. Please try again.",
      answered: response.status < 500,
    };
  } catch {
    return { ok: false, error: "Network error. Please try again.", answered: false };
  }
}

// The upload route refuses photos of 4 MB and more, which many phones take.
const MAX_PROOF_BYTES = 4_000_000;
const SHRUNK_PROOF_EDGE_PX = 2400;

export async function uploadProofPhoto(
  bountyId: string,
  file: File,
): Promise<
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string }
> {
  let photo: Blob = file;

  if (file.size >= MAX_PROOF_BYTES)
    try {
      photo = (await shrinkPhoto(file, SHRUNK_PROOF_EDGE_PX)).blob;
    } catch {
      return {
        ok: false,
        error:
          "This photo is over 4 MB and could not be made smaller. Try a JPEG or a smaller photo.",
      };
    }

  try {
    const response = await fetch(
      `/api/bounties/proof-photo?bountyId=${encodeURIComponent(bountyId)}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": photo.type || "application/octet-stream" },
        body: photo,
      },
    );

    const wire: unknown = await response.json();

    if (response.ok) {
      const ok = Schema.decodeUnknownResult(UploadOk)(wire);

      if (Result.isSuccess(ok)) return { ok: true, url: ok.success.url };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Could not upload proof photo.",
    };
  } catch {
    return { ok: false, error: "Network error uploading proof photo." };
  }
}

export async function fetchMatchingShippingYards(
  params: {
    readonly make: string;
    readonly model: string;
    readonly yearMin: number;
    readonly yearMax: number;
    readonly zip?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<readonly BountyShippingYard[]> {
  const search = new URLSearchParams({
    make: params.make.trim(),
    model: params.model.trim(),
    yearMin: String(params.yearMin),
    yearMax: String(params.yearMax),
  });

  const cleanZip = params.zip?.trim() ?? "";

  if (/^\d{5}$/u.test(cleanZip)) search.set("zip", cleanZip);

  try {
    const response = await fetch(`/api/bounties/shipping-yards?${search.toString()}`, {
      credentials: "same-origin",
      ...(signal ? { signal } : undefined),
    });

    if (!response.ok) return [];
    const parsed = Schema.decodeUnknownOption(ShippingYardsPayload)(await response.json());

    return Option.isSome(parsed) ? parsed.value.yards : [];
  } catch {
    return [];
  }
}

export async function resolvePullerZip(
  zip: string,
): Promise<{ readonly lat: number; readonly lng: number; readonly label: string } | null> {
  if (!/^\d{5}$/u.test(zip.trim())) return null;

  try {
    const response = await fetch(`/api/dashboard/zip?zip=${encodeURIComponent(zip.trim())}`, {
      credentials: "same-origin",
      cache: "no-store",
    });

    if (!response.ok) return null;
    const parsed = Schema.decodeUnknownOption(ZipPlace)(await response.json());

    return Option.isSome(parsed) ? parsed.value : null;
  } catch {
    return null;
  }
}

export async function startConnectOnboarding(): Promise<
  | { readonly ok: true; readonly url: string }
  | { readonly ok: true; readonly unavailable: true; readonly message: string }
  | { readonly ok: false; readonly error: string }
> {
  try {
    const response = await fetch("/api/bounties/connect/onboard", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
    });

    const wire: unknown = await response.json();

    if (response.ok) {
      const unavailable = Schema.decodeUnknownResult(ConnectUnavailable)(wire);

      if (Result.isSuccess(unavailable))
        return { ok: true, unavailable: true, message: unavailable.success.message };

      const ok = Schema.decodeUnknownResult(UploadOk)(wire);

      if (Result.isSuccess(ok)) return { ok: true, url: ok.success.url };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Could not start Stripe Express setup.",
    };
  } catch {
    return { ok: false, error: "Network error starting Stripe Express setup." };
  }
}

export async function syncConnectStatus(): Promise<
  | { readonly ok: true; readonly payoutStatus: PayoutStatus }
  | { readonly ok: false; readonly error: string }
> {
  try {
    const response = await fetch("/api/bounties/connect/sync", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
    });

    const wire: unknown = await response.json();

    if (response.ok) {
      const ok = Schema.decodeUnknownResult(SyncOk)(wire);

      if (Result.isSuccess(ok)) return { ok: true, payoutStatus: ok.success.payoutStatus };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Could not refresh payout status.",
    };
  } catch {
    return { ok: false, error: "Network error refreshing payout status." };
  }
}

export async function startEscrowCheckout(
  bountyId: string,
): Promise<
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string }
> {
  try {
    const response = await fetch("/api/bounties/escrow/checkout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bountyId }),
    });

    const wire: unknown = await response.json();

    if (response.ok) {
      const ok = Schema.decodeUnknownResult(UploadOk)(wire);

      if (Result.isSuccess(ok)) return { ok: true, url: ok.success.url };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Could not start the payment.",
    };
  } catch {
    return { ok: false, error: "Network error starting the payment." };
  }
}

export async function loadBountyHandoff(
  bountyId: string,
): Promise<
  | { readonly state: "ready"; readonly handoff: BountyHandoff }
  | { readonly state: "closed"; readonly message: string }
  | { readonly state: "signed_out" }
  | { readonly state: "failed"; readonly message: string }
> {
  try {
    const response = await fetch(`/api/bounties/handoff?bounty=${encodeURIComponent(bountyId)}`, {
      credentials: "same-origin",
      cache: "no-store",
    });

    if (response.ok) {
      const handoff = Schema.decodeUnknownOption(BountyHandoff)(await response.json());

      if (Option.isSome(handoff)) return { state: "ready", handoff: handoff.value };
    }

    if (response.status === 401) return { state: "signed_out" };

    if (response.status === 409) {
      const closed = Schema.decodeUnknownOption(ApiError)(await response.json());

      if (Option.isSome(closed)) return { state: "closed", message: closed.value.error };
    }

    // The server reports its own 503. Anything else should not happen, and only this page sees it.
    if (response.status !== 503)
      recordBuyerEvent({
        event: "bounty_details_failed",
        properties: { status: response.status },
      });

    return {
      state: "failed",
      message: "Something went wrong on our side. The payment is still held.",
    };
  } catch {
    return {
      state: "failed",
      message: "Check your signal. We try again on our own when you are back online.",
    };
  }
}

export async function releaseEscrowPayout(
  bountyId: string,
): Promise<
  | { readonly ok: true; readonly transferId: string }
  | { readonly ok: false; readonly error: string }
> {
  try {
    const response = await fetch("/api/bounties/escrow/release", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bountyId }),
    });

    const wire: unknown = await response.json();

    if (response.ok) {
      const ok = Schema.decodeUnknownResult(ReleaseOk)(wire);

      if (Result.isSuccess(ok)) return { ok: true, transferId: ok.success.transferId };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Could not release payout.",
    };
  } catch {
    return { ok: false, error: "Network error releasing payout." };
  }
}
