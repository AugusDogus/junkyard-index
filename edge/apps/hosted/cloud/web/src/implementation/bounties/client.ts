import { BountyBoardState, type BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Option, Result, Schema } from "effect";

const decodeBoard = Schema.decodeUnknownOption(BountyBoardState);
const MutateOk = Schema.Struct({ id: Schema.String, status: Schema.String });
const ApiError = Schema.Struct({ error: Schema.NonEmptyString });
const UploadOk = Schema.Struct({ url: Schema.NonEmptyString });

const ZipPlace = Schema.Struct({
  lat: Schema.Finite,
  lng: Schema.Finite,
  label: Schema.String,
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

export async function sendBountyCommand(
  command: BountyCommand,
): Promise<
  | { readonly ok: true; readonly id: string; readonly status: string }
  | { readonly ok: false; readonly error: string }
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

      if (Result.isSuccess(ok)) return { ok: true, id: ok.success.id, status: ok.success.status };
    }

    const err = Schema.decodeUnknownResult(ApiError)(wire);

    return {
      ok: false,
      error: Result.isSuccess(err) ? err.success.error : "Action failed. Please try again.",
    };
  } catch {
    return { ok: false, error: "Network error. Please try again." };
  }
}

export async function uploadProofPhoto(
  bountyId: string,
  file: File,
): Promise<
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string }
> {
  try {
    const response = await fetch(
      `/api/bounties/proof-photo?bountyId=${encodeURIComponent(bountyId)}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": file.type || "application/octet-stream" },
        body: file,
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
