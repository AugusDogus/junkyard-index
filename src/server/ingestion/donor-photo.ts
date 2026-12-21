import { createHash } from "node:crypto";
import { Data } from "effect";
import { parseDonorPhotoHeaderPureTs } from "./donor-photo-validate";

type SharpFn = typeof import("sharp");
let sharpLoader: Promise<SharpFn | null> | undefined;

function loadSharp(): Promise<SharpFn | null> {
  if (!sharpLoader) {
    sharpLoader = import("sharp")
      .then((mod): SharpFn | null => {
        const candidate: unknown = "default" in mod ? mod.default : mod;
        return typeof candidate === "function" ? (candidate as SharpFn) : null;
      })
      .catch(() => null);
  }
  return sharpLoader;
}

export type DonorPhoto = {
  hash: string;
  bytes: Buffer;
  mime: "image/jpeg" | "image/png";
};
const maximumBytes = 4_000_000;
const maximumPixels = 16_000_000;

/** A well-formed image published above the preservation bounds. Retrying
 * cannot change it, so callers may list the donor without its photo. */
export class DonorPhotoOversized extends Data.TaggedError(
  "DonorPhotoOversized",
)<{ detail: string }> {
  override get message() {
    return "Donor photo exceeds its " + this.detail;
  }
}

export const DonorPhoto = {
  maximumBytes,
  validHash(hash: string): boolean {
    return /^[a-f0-9]{64}$/.test(hash);
  },
  async parse(bytes: Uint8Array): Promise<DonorPhoto> {
    if (bytes.length > maximumBytes)
      throw new DonorPhotoOversized({
        detail: "byte bound (" + bytes.length + " of 4,000,000 bytes)",
      });
    if (bytes.length === 0) throw new Error("Donor photo is empty");
    const copy = Buffer.from(bytes);
    const sharp = await loadSharp();
    if (sharp) {
      // Header-only read; the decoder below enforces the pixel limit itself.
      const metadata = await sharp(copy, { failOn: "warning" }).metadata();
      if (
        (metadata.format !== "jpeg" && metadata.format !== "png") ||
        (metadata.pages ?? 1) !== 1 ||
        !metadata.width ||
        !metadata.height
      )
        throw new Error("Donor photo must be a single JPEG or PNG");
      if (metadata.width * metadata.height > maximumPixels)
        throw new DonorPhotoOversized({
          detail:
            "pixel bound (" +
            metadata.width +
            "x" +
            metadata.height +
            " above 16 million pixels)",
        });
      // Decode all pixels before accepting the original, unmodified source bytes.
      await sharp(copy, {
        failOn: "warning",
        limitInputPixels: maximumPixels,
      }).stats();
      return {
        hash: createHash("sha256").update(copy).digest("hex"),
        bytes: copy,
        mime: metadata.format === "jpeg" ? "image/jpeg" : "image/png",
      };
    }
    const header = parseDonorPhotoHeaderPureTs(copy);
    if (!header) throw new Error("Donor photo must be a single JPEG or PNG");
    if (header.width * header.height > maximumPixels)
      throw new DonorPhotoOversized({
        detail:
          "pixel bound (" +
          header.width +
          "x" +
          header.height +
          " above 16 million pixels)",
      });
    return {
      hash: createHash("sha256").update(copy).digest("hex"),
      bytes: copy,
      mime: header.mime,
    };
  },
  async read(response: Response): Promise<DonorPhoto> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Donor photo response has no body");
    try {
      const mime = response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase();
      if (
        response.status !== 200 ||
        response.headers.has("content-range") ||
        (mime !== "image/jpeg" && mime !== "image/png")
      )
        throw new Error(
          `Donor photo response must be a complete HTTP 200 JPEG or PNG; received HTTP ${response.status}, MIME ${mime ?? "missing"}, range ${response.headers.get("content-range") ?? "none"}`,
        );
      const declared = response.headers.get("content-length");
      if (declared !== null && !/^\d+$/.test(declared))
        throw new Error(
          "Donor photo response has a malformed Content-Length " + declared,
        );
      if (declared !== null && Number(declared) > maximumBytes)
        throw new DonorPhotoOversized({
          detail: "byte bound (Content-Length " + declared + " of 4,000,000)",
        });
      const chunks: Uint8Array[] = [];
      let length = 0;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        if (length > maximumBytes)
          throw new DonorPhotoOversized({
            detail: "byte bound (streamed body above 4,000,000 bytes)",
          });
        chunks.push(next.value);
      }
      if (declared !== null && Number(declared) !== length)
        throw new Error(
          "Donor photo response length differs from Content-Length",
        );
      const photo = await DonorPhoto.parse(Buffer.concat(chunks));
      if (photo.mime !== mime)
        throw new Error(
          `Donor photo decoded as ${photo.mime} but the response declared ${mime}`,
        );
      return photo;
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  },
} as const;
