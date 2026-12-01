import { get } from "@vercel/blob";
import { z } from "zod/v4";
import { boundedText } from "../../src/server/search-hour-transfer";

export const archiveEtag = z
  .string()
  .regex(/^(?:"[A-Za-z0-9._:-]{1,200}"|[A-Za-z0-9._:-]{1,200})$/u);

export async function readPrivateArchiveBlob(
  token: string,
  pathname: string,
  limit: number,
) {
  const result = await get(pathname, {
    access: "private",
    headers: { "accept-encoding": "identity" },
    useCache: false,
    token,
    abortSignal: AbortSignal.timeout(15_000),
  });
  if (!result) return null;
  if (result.statusCode !== 200)
    throw Error("Incomplete private archive response for " + pathname);
  const { blob, headers, stream } = result;
  // The SDK reports a successful ranged GET as statusCode 200 as well.
  if (
    headers.has("content-range") ||
    (headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity"
  ) {
    await stream.cancel();
    throw Error("Expected a complete identity representation for " + pathname);
  }
  if (
    blob.pathname !== pathname ||
    blob.contentType.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !Number.isSafeInteger(blob.size) ||
    blob.size <= 0 ||
    blob.size > limit ||
    !archiveEtag.safeParse(blob.etag).success
  ) {
    await stream.cancel();
    throw Error("Invalid private archive metadata for " + pathname);
  }
  const text = await boundedText(stream, blob.size);
  const bytes = Buffer.from(text);
  if (bytes.length !== blob.size)
    throw Error("Incomplete private archive body for " + pathname);
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected a JSON archive object for " + pathname);
  return { bytes, etag: blob.etag };
}
