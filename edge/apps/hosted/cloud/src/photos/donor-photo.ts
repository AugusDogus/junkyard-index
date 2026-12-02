import { Schema } from "effect";

export const photoPrefix = "/api/inventory-photos/";
export const photoHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const photoType = Schema.Literals(["image/jpeg", "image/png"]);
const maximumPhotoBytes = 4_000_000;

export const photoSize = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: maximumPhotoBytes }),
);
