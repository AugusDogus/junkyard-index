import { Data } from "effect";

const MiB = 1024 * 1024;

/** Why a provider response body could not be used. */
export type ProviderBodyFault =
  | {
      readonly kind: "truncated";
      readonly evidence: "content-length";
      readonly receivedBytes: number;
      readonly declaredLength: string;
    }
  | {
      readonly kind: "truncated";
      readonly evidence: "unclosed-document";
      readonly receivedBytes: number;
      /** Whether the body still contains a closing html tag. */
      readonly closesHtml: boolean;
    }
  | { readonly kind: "oversize"; readonly limitBytes: number }
  | {
      readonly kind: "malformed-encoding";
      readonly receivedBytes: number;
      readonly detail: string;
    };

/** Why a provider refused a request before its body was read: HTTP 429, or
 * a 5xx while its origin is unavailable. `retryAfterMs` is the provider's
 * Retry-After, capped at a day, or null when it sent none. */
export type ProviderRefusalFault =
  | {
      readonly kind: "rate-limited";
      readonly status: 429;
      readonly retryAfterMs: number | null;
    }
  | {
      readonly kind: "origin-unavailable";
      readonly status: number;
      readonly retryAfterMs: number | null;
    };

/** The provider did not deliver a complete response within `afterMs`, at the
 * request (headers) or across the request and its body read together. */
export type ProviderTimeoutFault = {
  readonly kind: "timeout";
  readonly afterMs: number;
};

export type ProviderFault =
  | ProviderBodyFault
  | ProviderRefusalFault
  | ProviderTimeoutFault;
export type ProviderFailureKind = ProviderFault["kind"];

const limit = (bytes: number) =>
  bytes % MiB === 0 ? `${bytes / MiB} MiB` : `${bytes} bytes`;

const retryAfter = (ms: number | null) =>
  ms === null ? "" : ` with Retry-After ${Math.ceil(ms / 1000)} s`;

/**
 * A provider refused a request (HTTP 429 or 5xx) or did not answer in time,
 * or its response body was cut off, larger than its source allows, or not valid UTF-8. The provider's data
 * was never read, so this is never a validation rejection, even under a
 * wrapper marked as one (`validationRejectionKind`). A refusal is an ordinary
 * failure the step retries. A truncated or malformed body is an ordinary
 * failure the step retries. An oversize body ends the attempt without step
 * retries only where the source enforces its body check
 * (`readBoundedResponseText`).
 */
export class ProviderFailure extends Data.TaggedError("ProviderFailure")<{
  readonly context: string;
  readonly fault: ProviderFault;
}> {
  get kind(): ProviderFailureKind {
    return this.fault.kind;
  }

  /** The refusal, when the provider refused the request (429 or 5xx). */
  get refusal(): ProviderRefusalFault | null {
    const fault = this.fault;
    return fault.kind === "rate-limited" || fault.kind === "origin-unavailable"
      ? fault
      : null;
  }

  /** Without a closing period, since provider wrappers append their own. */
  override get message() {
    const fault = this.fault;
    switch (fault.kind) {
      case "truncated":
        return fault.evidence === "content-length"
          ? `Incomplete ${this.context}: received ${fault.receivedBytes} bytes, expected ${fault.declaredLength}; the body was cut off. Prior inventory and checkpoint are unchanged; the source handles this as a failed read, and a repeat means the provider is cutting responses off`
          : `${this.context} ${fault.closesHtml ? "is not one complete HTML document (exactly one html and body element, ending in </body></html>)" : "ended before </html>"} after ${fault.receivedBytes} bytes; the body was incomplete. Prior inventory and checkpoint are unchanged; the source handles this as a failed read, and a repeat means the provider is cutting responses off`;
      case "oversize":
        return `${this.context} exceeds ${limit(fault.limitBytes)}; the body was not accepted and prior inventory is preserved. If it recurs, inspect catalog growth and raise the source's limit`;
      case "rate-limited":
        return `${this.context} answered HTTP 429 Too Many Requests${retryAfter(fault.retryAfterMs)}; the provider asked this client to slow down. Nothing from the response was read and prior inventory and checkpoint are unchanged; retry after the provider's wait`;
      case "origin-unavailable":
        return `${this.context} answered HTTP ${fault.status}${retryAfter(fault.retryAfterMs)}; the provider's origin was unavailable. Nothing from the response was read and prior inventory and checkpoint are unchanged; the request is retried, and a repeat means the provider is down`;
      case "timeout":
        return `${this.context} did not deliver a complete response within ${Math.round(fault.afterMs / 1000)} s (timed out). Nothing from the response was read and prior inventory and checkpoint are unchanged; the request is retried later, and a repeat means the provider is overloaded`;
      case "malformed-encoding":
        return `${this.context} is not valid UTF-8 after ${fault.receivedBytes} bytes (${fault.detail}); the body was not accepted and prior inventory is preserved. The source handles this as a failed read; if it persists, inspect the provider's declared charset`;
    }
  }
}
