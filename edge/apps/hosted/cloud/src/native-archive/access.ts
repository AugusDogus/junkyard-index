import type { Effect } from "effect";
import type { NativeAttempt, NativeResponse } from "./contract.ts";

export interface StoredDocument extends NativeResponse {
  bytes: number;
}

export interface FinishedAttempt {
  status: number;
  admittedAt: string;
  finishedAt: string;
  document: StoredDocument | null;
}

// Implementations check the complete original sent-request identity. accept
// serializes against budget finish so an upload arriving after closure cannot
// manufacture a receipt on a previously successful attempt.
export interface ArchiveAuthority<E> {
  pending: (attempt: NativeAttempt) => Effect.Effect<boolean, E>;
  accept: (attempt: NativeAttempt, receipt: StoredDocument) => Effect.Effect<boolean, E>;
  finished: (attempt: NativeAttempt) => Effect.Effect<FinishedAttempt | null, E>;
}

export const documentPath = (a: NativeAttempt, sha256: string) =>
  a.source === "army"
    ? `archive/army/${a.day}/${a.runId}/document/${sha256}`
    : "archive/native/" + a.stack + "/" + a.source + "/" + a.day + "/" + a.attemptId + "/body";
