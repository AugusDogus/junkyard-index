import { createHash } from "node:crypto";
import { Schema } from "effect";

export const ordinarySha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export const OrdinaryArchiveRelease = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  candidateRunId: Schema.String.check(Schema.isUUID(4)),
  legacyRunId: Schema.String.check(Schema.isUUID(4)),
  manifestSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

export type OrdinaryArchiveRelease = typeof OrdinaryArchiveRelease.Type;

export function ordinaryArchivePrefix(source: string, release: OrdinaryArchiveRelease) {
  return `archive/${source}/${release.day}/${release.legacyRunId}/`;
}

type DocumentReceipt = { url: string; sha256: string; bytes: number };

export function ordinaryDocumentPath(document: DocumentReceipt) {
  return "document/" + ordinarySha256(document.url) + "/" + document.sha256;
}
