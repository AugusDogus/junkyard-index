import { Schema } from "effect";

export const photoPrefix = "/api/inventory-photos/";
export const mirroredPhotoPrefix = "/api/inventory-photos/m/";
export const photoHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const photoMonth = Schema.String.check(Schema.isPattern(/^\d{4}-(?:0[1-9]|1[0-2])$/u));
export const photoType = Schema.Literals(["image/jpeg", "image/png"]);
const maximumPhotoBytes = 4_000_000;

export const photoSize = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: maximumPhotoBytes }),
);

export function parseMirroredPhotoSegments(
  rest: string,
): { readonly month: string; readonly hash: string } | null {
  const parts = rest.split("/");

  if (parts.length !== 2) return null;
  const [month, hash] = parts;

  if (!Schema.is(photoMonth)(month) || !Schema.is(photoHash)(hash)) return null;

  return { month, hash };
}
