import { Data } from "effect";

function getCauseMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export class RequestTimeoutError extends Data.TaggedError(
  "RequestTimeoutError",
)<{
  context: string;
  cause: unknown;
}> {
  override get message() {
    return `${this.context} timed out: ${getCauseMessage(this.cause)}`;
  }
}

export class ProviderRequestError extends Data.TaggedError(
  "ProviderRequestError",
)<{
  context: string;
  cause: unknown;
}> {
  override get message() {
    return `${this.context} request failed: ${getCauseMessage(this.cause)}`;
  }
}

export class PypSessionError extends Data.TaggedError("PypSessionError")<{
  phase: "open" | "fetch";
  cause: unknown;
}> {
  override get message() {
    return `PYP direct HTTP ${this.phase}: ${getCauseMessage(this.cause)}`;
  }
}

export class Row52ProviderError extends Data.TaggedError("Row52ProviderError")<{
  skip: number;
  cause: unknown;
}> {
  override get message() {
    return `Row52 at skip=${this.skip}: ${getCauseMessage(this.cause)}`;
  }
}

export class AutorecyclerProviderError extends Data.TaggedError(
  "AutorecyclerProviderError",
)<{
  from: number;
  cause: unknown;
}> {
  override get message() {
    return `AutoRecycler at from=${this.from}: ${getCauseMessage(this.cause)}`;
  }
}

export class PullapartProviderError extends Data.TaggedError(
  "PullapartProviderError",
)<{
  cursor: string;
  cause: unknown;
}> {
  override get message() {
    return `Pull-A-Part at ${this.cursor}: ${getCauseMessage(this.cause)}`;
  }
}

export class TapInventoryProviderError extends Data.TaggedError(
  "TapInventoryProviderError",
)<{
  cursor: string;
  cause: unknown;
}> {
  override get message() {
    return `TAP inventory at ${this.cursor}: ${getCauseMessage(this.cause)}`;
  }
}

export class BrowserSessionError extends Data.TaggedError(
  "BrowserSessionError",
)<{
  phase: "lease" | "open" | "fetch" | "rotate" | "close";
  cause: unknown;
}> {
  override get message() {
    return `Browser session ${this.phase}: ${getCauseMessage(this.cause)}`;
  }
}

export class PersistenceError extends Data.TaggedError("PersistenceError")<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return `Persistence ${this.operation}: ${getCauseMessage(this.cause)}`;
  }
}
