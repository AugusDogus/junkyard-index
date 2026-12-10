import { createHash } from "node:crypto";
import { Data } from "effect";
import sharp from "sharp";

type Mime = "image/jpeg" | "image/png";
/** Exact bytes with their SHA-256 content identity. */
type Encoded = { hash: string; bytes: Buffer; mime: Mime };
/** Stored bytes are always within the storage bounds. A downscaled photo also
 * carries the provider's source bytes, which native evidence capture records. */
export type DonorPhoto =
  | (Encoded & { kind: "original" })
  | (Encoded & { kind: "downscaled"; source: Encoded });

// Storage bounds: a stored photo is never larger than this.
const maximumBytes = 4_000_000;
const maximumPixels = 16_000_000;
// Safety bounds: larger sources are skipped without being decoded.
const maximumSourceBytes = 25_000_000;
const maximumSourcePixels = 100_000_000;
const longEdge = 2560;
// Pinned so identical sources always produce identical stored bytes and
// hashes. The second pass is the single lower-quality retry.
const passes = [
  {
    jpeg: { quality: 82, mozjpeg: true, chromaSubsampling: "4:2:0" },
    png: { compressionLevel: 9, adaptiveFiltering: true, palette: false },
  },
  {
    jpeg: { quality: 70, mozjpeg: true, chromaSubsampling: "4:2:0" },
    png: { compressionLevel: 6, palette: true, quality: 70, effort: 4 },
  },
] as const satisfies readonly {
  jpeg: sharp.JpegOptions;
  png: sharp.PngOptions;
}[];

/** A well-formed image that cannot be stored within the bounds: beyond the
 * download or decode guard, or still too large after downscaling. Retrying
 * cannot change it, so callers list the donor without its photo. */
export class DonorPhotoOversized extends Data.TaggedError(
  "DonorPhotoOversized",
)<{ bound: "download" | "pixels" | "encoded"; detail: string }> {
  override get message() {
    return (
      "Donor photo exceeds its " + this.bound + " bound (" + this.detail + ")"
    );
  }
}

const encoded = (bytes: Buffer, mime: Mime): Encoded => ({
  hash: createHash("sha256").update(bytes).digest("hex"),
  bytes,
  mime,
});

async function header(bytes: Buffer) {
  // Header-only read without sharp's default 268 MP limit, so an image above
  // the 100 MP guard is skipped as oversized instead of failing. Decoders
  // below enforce their own pixel limits.
  const metadata = await sharp(bytes, {
    failOn: "warning",
    limitInputPixels: false,
  }).metadata();
  if (
    (metadata.format !== "jpeg" && metadata.format !== "png") ||
    (metadata.pages ?? 1) !== 1 ||
    !metadata.width ||
    !metadata.height
  )
    throw new Error("Donor photo must be a single JPEG or PNG");
  return {
    mime:
      metadata.format === "jpeg"
        ? ("image/jpeg" as const)
        : ("image/png" as const),
    pixels: metadata.width * metadata.height,
    alpha: metadata.hasAlpha,
  };
}

/** Decodes every pixel of in-bound bytes before accepting them unchanged. */
async function decoded(bytes: Buffer, mime: Mime): Promise<Encoded> {
  await sharp(bytes, {
    failOn: "warning",
    limitInputPixels: maximumPixels,
  }).stats();
  return encoded(bytes, mime);
}

/** An alpha channel alone does not keep PNG: opaque RGBA photos become JPEG. */
async function translucent(bytes: Buffer): Promise<boolean> {
  const stats = await sharp(bytes, {
    failOn: "warning",
    limitInputPixels: maximumSourcePixels,
  }).stats();
  return !stats.isOpaque;
}

/** Fits within 2560 px on the long edge without enlarging, applying EXIF
 * orientation. JPEG unless the source is translucent; one lower-quality
 * retry. The source hash is written as the only EXIF field, so sources that
 * differ only in stripped metadata still store distinct bytes and hashes. */
async function downscale(source: Encoded, alpha: boolean): Promise<Encoded> {
  const mime = alpha ? "image/png" : "image/jpeg";
  let smallest = Number.POSITIVE_INFINITY;
  for (const pass of passes) {
    const pipeline = sharp(source.bytes, {
      failOn: "warning",
      limitInputPixels: maximumSourcePixels,
    })
      .rotate()
      .resize({
        width: longEdge,
        height: longEdge,
        fit: "inside",
        withoutEnlargement: true,
      })
      .withExif({
        IFD0: { ImageDescription: "source-sha256:" + source.hash },
      });
    const bytes = await (
      alpha ? pipeline.png(pass.png) : pipeline.jpeg(pass.jpeg)
    ).toBuffer();
    if (bytes.length <= maximumBytes) return decoded(bytes, mime);
    smallest = Math.min(smallest, bytes.length);
  }
  throw new DonorPhotoOversized({
    bound: "encoded",
    detail:
      "smallest " +
      longEdge +
      " px re-encode is " +
      smallest +
      " of 4,000,000 bytes",
  });
}

export const DonorPhoto = {
  maximumBytes,
  maximumSourceBytes,
  validHash(hash: string): boolean {
    return /^[a-f0-9]{64}$/.test(hash);
  },
  /** The exact bytes the photo was parsed from. */
  source(photo: DonorPhoto): Encoded {
    return photo.kind === "downscaled" ? photo.source : photo;
  },
  /** Accepts in-bound bytes unchanged and downscales larger ones. Stored
   * bytes are what the hash addresses, so a re-crawl of the same source
   * yields the same hash. */
  async parse(bytes: Uint8Array): Promise<DonorPhoto> {
    if (bytes.length > maximumSourceBytes)
      throw new DonorPhotoOversized({
        bound: "download",
        detail: bytes.length + " of 25,000,000 bytes",
      });
    if (bytes.length === 0) throw new Error("Donor photo is empty");
    const copy = Buffer.from(bytes);
    const image = await header(copy);
    if (image.pixels > maximumSourcePixels)
      throw new DonorPhotoOversized({
        bound: "pixels",
        detail: image.pixels + " of 100,000,000 pixels",
      });
    if (copy.length <= maximumBytes && image.pixels <= maximumPixels)
      return { kind: "original", ...(await decoded(copy, image.mime)) };
    const source = encoded(copy, image.mime);
    const alpha = image.alpha && (await translucent(copy));
    return { kind: "downscaled", ...(await downscale(source, alpha)), source };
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
      if (declared !== null && Number(declared) > maximumSourceBytes)
        throw new DonorPhotoOversized({
          bound: "download",
          detail: "Content-Length " + declared + " of 25,000,000 bytes",
        });
      const chunks: Uint8Array[] = [];
      let length = 0;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        if (length > maximumSourceBytes)
          throw new DonorPhotoOversized({
            bound: "download",
            detail: "streamed body above 25,000,000 bytes",
          });
        chunks.push(next.value);
      }
      if (declared !== null && Number(declared) !== length)
        throw new Error(
          "Donor photo response length differs from Content-Length",
        );
      const photo = await DonorPhoto.parse(Buffer.concat(chunks));
      if (DonorPhoto.source(photo).mime !== mime)
        throw new Error(
          `Donor photo decoded as ${DonorPhoto.source(photo).mime} but the response declared ${mime}`,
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
