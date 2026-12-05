import { createHash } from "node:crypto";

export function archiveCandidateRunId(source: "alsauto" | "littleton", sourceRun: string) {
  const bytes = createHash("sha256")
    .update(source + "-publication/v1/" + sourceRun)
    .digest();

  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex", 0, 16);

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
