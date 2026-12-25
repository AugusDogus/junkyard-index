import { Predicate } from "effect";
import type { YardPhoto } from "./sandbox-state.ts";

const MAX_EDGE_PX = 1280;
const JPEG_QUALITY = 0.8;

function hexFromBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";

  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return hex;
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  if ("crypto" in globalThis && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);

    return hexFromBuffer(digest);
  }

  // Fallback deterministic digest when running in an insecure HTTP test context without subtle crypto.
  const bytes = new Uint8Array(buffer);
  let hash = 2166136261;

  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }

  return Math.abs(hash).toString(16).padStart(64, "0");
}

function loadImageElement(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Could not decode image file."));
    image.src = objectUrl;
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;

      if (Predicate.isString(result)) resolve(result);
      else reject(new Error("Could not read compressed image."));
    };

    reader.onerror = () => reject(new Error("Could not read compressed image."));
    reader.readAsDataURL(blob);
  });
}

export function formatKilobytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;

  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface CompressedPhotoUpload {
  readonly blob: Blob;
  readonly preview: YardPhoto;
}

/** Redraws a photo as a JPEG whose longer side is at most `maxEdgePx`. */
export async function shrinkPhoto(file: File, maxEdgePx: number) {
  const objectUrl = URL.createObjectURL(file);

  try {
    const image = await loadImageElement(objectUrl);
    const sourceWidth = image.naturalWidth || 1280;
    const sourceHeight = image.naturalHeight || 960;
    const scale = Math.min(1, maxEdgePx / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext("2d");

    if (!context) throw new Error("Canvas 2D context unavailable.");

    context.drawImage(image, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => {
          if (result) resolve(result);
          else reject(new Error("JPEG compression failed."));
        },
        "image/jpeg",
        JPEG_QUALITY,
      );
    });

    return { blob, width, height };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function compressDonorPhotoForUpload(file: File): Promise<CompressedPhotoUpload> {
  const { blob, width, height } = await shrinkPhoto(file, MAX_EDGE_PX);
  const [buffer, dataUrl] = await Promise.all([blob.arrayBuffer(), blobToDataUrl(blob)]);
  const sha256 = await sha256Hex(buffer);

  return {
    blob,
    preview: {
      id: `photo-${sha256.slice(0, 12)}-${Date.now()}`,
      dataUrl,
      sha256,
      originalBytes: Math.max(1, file.size),
      compressedBytes: Math.max(1, blob.size),
      width,
      height,
    },
  };
}

export async function compressDonorPhoto(file: File): Promise<YardPhoto> {
  const { preview } = await compressDonorPhotoForUpload(file);

  return preview;
}
