import {
  catalogRead,
  observeFetch,
  recordNative,
} from "./chesterfield-observed";
import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  ChesterfieldQuerySchema,
  chesterfieldSearchYears,
  parseChesterfieldForm,
  parseChesterfieldInventory,
  type ChesterfieldQuery,
  type ChesterfieldRecord,
} from "./chesterfield-parser";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";
import { ProviderRefusedDeferred } from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";

export const CHESTERFIELD_ORIGIN = "https://chesterfieldauto.com";
export const CHESTERFIELD_INVENTORY_URL =
  CHESTERFIELD_ORIGIN + "/search-our-inventory-by-location";
const CHESTERFIELD_REFUSAL_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;
type Form = ReturnType<typeof parseChesterfieldForm>;

export class ChesterfieldProviderError extends Data.TaggedError(
  "ChesterfieldProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return `Chesterfield ${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}. No advanced checkpoint is accepted and published inventory is preserved. Inspect the native response and retry the last validated checkpoint.`;
  }
}

export interface ChesterfieldSession {
  html: string;
  makes: Form["makes"];
  lower: string;
  upper: string;
  directory(
    makeId: string,
  ): Effect.Effect<
    Form["models"],
    ChesterfieldProviderError | ProviderRefusedDeferred
  >;
  search(
    query: ChesterfieldQuery,
  ): Effect.Effect<
    ChesterfieldRecord[],
    ChesterfieldProviderError | ProviderRefusedDeferred
  >;
  newest(): Effect.Effect<
    ChesterfieldRecord[],
    ChesterfieldProviderError | ProviderRefusedDeferred
  >;
}

function isTransientChesterfieldError(cause: unknown): boolean {
  const text =
    cause instanceof Error ? `${cause.name} ${cause.message}` : String(cause);
  return /TimeoutError|operation timed out|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket connection was closed|fetch failed/i.test(
    text,
  );
}

export const ChesterfieldSession = {
  /** Same-session public form state stays in memory, outside durable cursors. */
  open(
    gate: ProviderRequestGate,
    options?: {
      readonly timeoutMs?: number;
      readonly maxAttempts?: number;
      readonly retryDelayMs?: number;
    },
  ): Effect.Effect<
    ChesterfieldSession,
    ChesterfieldProviderError | ProviderRefusedDeferred
  > {
    const requestTimeoutMs = options?.timeoutMs ?? 35_000;
    const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    const retryDelayMs = options?.retryDelayMs ?? 1_000;
    return Effect.gen(function* () {
      const cookies = new Map<string, string>();
      function request(key: string, path: string, body?: string) {
        const url = CHESTERFIELD_ORIGIN + path;
        return gate(
          Effect.tryPromise({
            try: async (signal) => {
              for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                try {
                  const timeout = AbortSignal.any([
                    signal,
                    AbortSignal.timeout(requestTimeoutMs),
                  ]);
                  const read = catalogRead(url, key, body);
                  const response = await observeFetch(read, () =>
                    fetch(url, {
                      method: body === undefined ? "GET" : "POST",
                      body,
                      redirect: "error",
                      signal: timeout,
                      headers: {
                        "User-Agent": "JunkyardIndex/1.0",
                        Accept: "text/html",
                        ...(cookies.size
                          ? {
                              Cookie: [...cookies]
                                .map(([name, value]) => `${name}=${value}`)
                                .join("; "),
                            }
                          : {}),
                        ...(body === undefined
                          ? {}
                          : {
                              "Content-Type":
                                "application/x-www-form-urlencoded",
                            }),
                      },
                    }),
                  );
                  if (
                    response.status !== 200 ||
                    response.headers.has("content-range") ||
                    response.headers
                      .get("content-type")
                      ?.split(";")[0]
                      ?.trim()
                      .toLowerCase() !== "text/html" ||
                    (response.url && response.url !== url)
                  ) {
                    const retryHeader = response.headers.get("retry-after");
                    await response.body?.cancel();
                    if (response.status === 429 || response.status === 503) {
                      const parsed =
                        retryHeader === null
                          ? null
                          : parseRetryAfterMs(retryHeader, Date.now());
                      const retryAfterMs =
                        parsed !== null && Number.isFinite(parsed) && parsed > 0
                          ? Math.min(parsed, 24 * 60 * 60 * 1000)
                          : null;
                      throw new ProviderRefusedDeferred({
                        failure: new ProviderFailure({
                          context: `Chesterfield ${path}`,
                          fault:
                            response.status === 429
                              ? {
                                  kind: "rate-limited",
                                  status: 429,
                                  retryAfterMs,
                                }
                              : {
                                  kind: "origin-unavailable",
                                  status: response.status,
                                  retryAfterMs,
                                },
                        }),
                        cooldown: CHESTERFIELD_REFUSAL_COOLDOWN,
                      });
                    }
                    throw new Error(
                      `Native form returned unexpected HTTP ${response.status}, MIME, range or destination`,
                    );
                  }
                  const html = await readIPullUPullResponseText(
                    response,
                    "Chesterfield " + path,
                    timeout,
                    undefined,
                    undefined,
                    read
                      ? (bytes) => {
                          recordNative(read, { kind: "html", bytes });
                        }
                      : undefined,
                  );
                  for (const cookie of response.headers.getSetCookie()) {
                    const pair = /^([^=;\s]+)=([^;]*)/.exec(cookie);
                    if (
                      !pair?.[1] ||
                      pair[2] === undefined ||
                      cookie.length > 8192
                    )
                      throw new Error("Invalid native session cookie");
                    cookies.set(pair[1], pair[2]);
                  }
                  if (cookies.size > 32)
                    throw new Error("Native session cookie bound exceeded");
                  return html;
                } catch (cause) {
                  if (
                    attempt >= maxAttempts ||
                    signal.aborted ||
                    !isTransientChesterfieldError(cause)
                  )
                    throw cause;
                  await new Promise((resolve) =>
                    setTimeout(resolve, retryDelayMs * attempt),
                  );
                }
              }
              throw new Error("Chesterfield public form request exhausted retries");
            },
            catch: (cause) =>
              cause instanceof ProviderRefusedDeferred
                ? cause
                : new ChesterfieldProviderError({
                    operation: "public form request",
                    cause,
                  }),
          }),
        );
      }
      const initialHtml = yield* request(
        "opening/298",
        "/search-our-inventory-by-location?SelectedMake.Id=298",
      );
      const initial = yield* ingestionValidation({
        try: () => parseChesterfieldForm(initialHtml),
        catch: (cause) =>
          new ChesterfieldProviderError({ operation: "bootstrap form", cause }),
      });
      let token = initial.token;
      function parse(html: string, expected?: ChesterfieldQuery) {
        const form = parseChesterfieldForm(html, expected);
        if (
          form.lower !== initial.lower ||
          form.upper !== initial.upper ||
          JSON.stringify(
            form.makes.slice().sort((a, b) => a.id.localeCompare(b.id)),
          ) !==
            JSON.stringify(
              initial.makes.slice().sort((a, b) => a.id.localeCompare(b.id)),
            )
        )
          throw new Error(
            "Native year bounds or make directory changed within this session",
          );
        token = form.token;
        return form;
      }
      const session: ChesterfieldSession = {
        html: initialHtml,
        makes: initial.makes,
        lower: initial.lower,
        upper: initial.upper,
        directory(makeId) {
          return Effect.gen(function* () {
            if (!initial.makes.some((make) => make.id === makeId))
              return yield* Effect.fail(
                new ChesterfieldProviderError({
                  operation: "model directory",
                  cause: "Requested make is absent from the native directory",
                }),
              );
            const html = yield* request(
              "directory/" + makeId,
              "/search-our-inventory-by-location?SelectedMake.Id=" + makeId,
            );
            return yield* ingestionValidation({
              try: () => {
                const form = parse(html);
                if (form.selectedMake !== makeId)
                  throw new Error(
                    "Native make selection differs from requested directory",
                  );
                return form.models;
              },
              catch: (cause) =>
                new ChesterfieldProviderError({
                  operation: "model directory " + makeId,
                  cause,
                }),
            });
          });
        },
        search(query) {
          return Effect.gen(function* () {
            if (
              !ChesterfieldQuerySchema.safeParse(query).success ||
              !initial.makes.some((make) => make.id === query.makeId)
            )
              return yield* Effect.fail(
                new ChesterfieldProviderError({
                  operation: "search",
                  cause: "Requested native make/model IDs are invalid",
                }),
              );
            const years = chesterfieldSearchYears(initial);
            const body = new URLSearchParams({
              SelectedMake: query.makeId,
              "BasicSearch.ModelId": query.modelId,
              "BasicSearch.BeginYear": years.begin,
              "BasicSearch.EndYear": years.end,
              __RequestVerificationToken: token,
            }).toString();
            const html = yield* request(
              "page/" + query.makeId + "/" + query.modelId,
              "/search-our-inventory-by-location?SelectedMake.Id=" +
                query.makeId,
              body,
            );
            return yield* ingestionValidation({
              try: () => {
                parse(html, query);
                return parseChesterfieldInventory(html);
              },
              catch: (cause) =>
                new ChesterfieldProviderError({
                  operation: "search " + query.makeId + "/" + query.modelId,
                  cause,
                }),
            });
          });
        },
        newest() {
          return request("newest", "/newest-cars").pipe(
            Effect.flatMap((html) =>
              ingestionValidation({
                try: () => parseChesterfieldInventory(html, 3),
                catch: (cause) =>
                  new ChesterfieldProviderError({
                    operation: "independent newest controls",
                    cause,
                  }),
              }),
            ),
          );
        },
      };
      return session;
    });
  },
} as const;
