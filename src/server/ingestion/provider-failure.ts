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

export type ProviderFailureKind = ProviderBodyFault["kind"];

const limit = (bytes: number) =>
  bytes % MiB === 0 ? `${bytes / MiB} MiB` : `${bytes} bytes`;

/**
 * A provider response body that was cut off, larger than its source allows,
 * or not valid UTF-8. The provider's data was never read, so this is never a
 * validation rejection, even under a wrapper marked as one
 * (`validationRejectionKind`). A truncated or malformed body is an ordinary
 * failure the step retries. An oversize body ends the attempt without step
 * retries only where the source enforces its body check
 * (`readBoundedResponseText`).
 */
export class ProviderFailure extends Data.TaggedError("ProviderFailure")<{
  readonly context: string;
  readonly fault: ProviderBodyFault;
}> {
  get kind(): ProviderFailureKind {
    return this.fault.kind;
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
      case "malformed-encoding":
        return `${this.context} is not valid UTF-8 after ${fault.receivedBytes} bytes (${fault.detail}); the body was not accepted and prior inventory is preserved. The source handles this as a failed read; if it persists, inspect the provider's declared charset`;
    }
  }
}
