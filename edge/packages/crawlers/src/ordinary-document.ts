import { createHash } from "node:crypto";

export const ordinarySha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
