import { Config, Effect, Option, Redacted, Schema } from "effect";

export const DEFAULT_NIGHTMAIL_BASE_URL = "https://nightmail.dev";

const NightmailBaseUrl = Schema.String.check(Schema.isPattern(/^https:\/\/[^\s/$.?#][^\s]*$/u));

const NightmailApiErrorBody = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
      requestId: Schema.optionalKey(Schema.String),
    }),
  ),
});

class NightmailError extends Schema.TaggedError<NightmailError>()("NightmailError", {
  message: Schema.String,
}) {}

export interface NightmailSendParams {
  readonly apiKey: Redacted.Redacted<string>;
  readonly baseUrl?: string | undefined;
  readonly from: string;
  readonly to: readonly [string, ...string[]];
  readonly replyTo?: readonly string[] | undefined;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly unsubscribeUrl?: string | undefined;
  readonly idempotencyKey?: string | undefined;
}

export const nightmailBaseUrlConfig = Config.option(
  Config.NonEmptyString("NIGHTMAIL_BASE_URL"),
).pipe(
  Effect.map((configured) => {
    if (Option.isNone(configured)) return DEFAULT_NIGHTMAIL_BASE_URL;

    const trimmed = configured.value.trim().replace(/\/+$/u, "");
    const decoded = Schema.decodeUnknownOption(NightmailBaseUrl)(trimmed);

    return Option.isSome(decoded) ? decoded.value : DEFAULT_NIGHTMAIL_BASE_URL;
  }),
);

export function extractUnsubscribeUrl(
  headers: Readonly<Record<string, string>>,
): string | undefined {
  const raw = headers["List-Unsubscribe"] ?? headers["list-unsubscribe"];

  if (!raw) return undefined;

  const match = /<(https:\/\/[^>\s]+)>/u.exec(raw);

  return match?.[1];
}

function formatErrorDetail(status: number, bodyText: string): string {
  try {
    const parsed = Schema.decodeUnknownOption(NightmailApiErrorBody)(JSON.parse(bodyText));

    if (Option.isSome(parsed) && parsed.value.error) {
      const { code, message, requestId } = parsed.value.error;

      const parts = [
        `Nightmail returned HTTP ${String(status)}`,
        code ? `(${code})` : "",
        message ? `: ${message}` : "",
        requestId ? ` [requestId=${requestId}]` : "",
      ];

      return parts.join("");
    }
  } catch {
    // Non-JSON error body; fall through to status-only message.
  }

  return `Nightmail returned HTTP ${String(status)}`;
}

export const sendNightmailEmail = (params: NightmailSendParams, transport: typeof fetch = fetch) =>
  Effect.tryPromise({
    try: async (signal) => {
      const baseUrl = (params.baseUrl ?? DEFAULT_NIGHTMAIL_BASE_URL).replace(/\/+$/u, "");

      const headers = {
        authorization: "Bearer " + Redacted.value(params.apiKey),
        "content-type": "application/json",
        ...(params.idempotencyKey ? { "idempotency-key": params.idempotencyKey } : undefined),
      };

      const replyTo = params.replyTo?.filter((address) => address.trim().length > 0);

      const response = await transport(baseUrl + "/v1/emails/send", {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: params.from,
          to: [...params.to],
          ...(replyTo && replyTo.length > 0 ? { replyTo } : undefined),
          kind: "transactional",
          subject: params.subject,
          text: params.text,
          html: params.html,
          ...(params.unsubscribeUrl ? { unsubscribe: { url: params.unsubscribeUrl } } : undefined),
        }),
        signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new Error(formatErrorDetail(response.status, bodyText));
      }
    },
    catch: (cause) =>
      new NightmailError({
        message: cause instanceof Error ? cause.message : "Nightmail email delivery failed.",
      }),
  });
