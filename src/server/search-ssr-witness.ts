import { signedByGrantIssuer } from "./search-grant-issuer";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Requester } from "@algolia/client-common";
import { projectAnsweredBatch, SHADOW_BYTES } from "~/lib/search-shadow-batch";
import { shadowStart, type ShadowSchedule } from "~/lib/search-shadow-window";
import type { ServerSearchWitness } from "~/lib/server-search-witness";
import type { SearchKeyGrant } from "~/lib/search-key-grant";
import { verifyShadowCredential } from "./search-shadow-credential";

export function createSsrWitness(options: {
  appId: string;
  serverKey: string;
  parentKey: string;
  start: ShadowSchedule;
  now: () => number;
  after: (task: () => Promise<void>) => void;
  store: (start: number, sentAt: number, value: string) => Promise<void>;
}): ServerSearchWitness {
  const scopes = new AsyncLocalStorage<SearchKeyGrant>();
  const installed = new WeakSet<Requester>();
  const app = options.appId.toLowerCase();
  const hosts = new Set([
    app + "-dsn.algolia.net",
    app + ".algolia.net",
    ...[1, 2, 3].map((i) => app + "-" + i + ".algolianet.com"),
  ]);
  return {
    scope: (grant, search) => scopes.run(grant, search),
    attach(requester) {
      if (installed.has(requester)) return;
      installed.add(requester);
      const send = requester.send.bind(requester);
      requester.send = (request) => {
        const sentAt = options.now();
        const result = send(request);
        // Leave transport, SDK retries, cache behavior and the buyer's promise unchanged.
        try {
          const grant = scopes.getStore();
          const start = shadowStart(options.start, sentAt);
          if (
            !grant ||
            start === null ||
            !request.data ||
            request.data.length > 65536 ||
            request.method !== "POST"
          )
            return result;
          const url = new URL(request.url);
          const headers = new Headers(request.headers);
          const credential = (name: string, expected: string) => {
            const values = [
              headers.get(name),
              ...url.searchParams.getAll(name),
            ].filter((v) => v !== null);
            return (
              expected.length > 0 &&
              values.length > 0 &&
              values.every((v) => v === expected)
            );
          };
          if (
            url.protocol !== "https:" ||
            url.username ||
            url.password ||
            url.port ||
            !hosts.has(url.hostname) ||
            url.pathname !== "/1/indexes/*/queries" ||
            !credential("x-algolia-application-id", options.appId) ||
            !credential("x-algolia-api-key", options.serverKey) ||
            [...url.searchParams.keys()].some(
              (key) =>
                ![
                  "x-algolia-application-id",
                  "x-algolia-api-key",
                  "x-algolia-agent",
                ].includes(key),
            )
          )
            return result;
          if (
            [...headers.keys()].some(
              (key) =>
                key.startsWith("x-algolia-") &&
                ![
                  "x-algolia-api-key",
                  "x-algolia-application-id",
                  "x-algolia-agent",
                ].includes(key),
            )
          )
            return result;
          const restrictions = verifyShadowCredential({
            credential: grant.apiKey,
            parentKey: options.parentKey,
            sentAtMs: sentAt,
          });
          if (
            grant.credential !== "secured" ||
            !signedByGrantIssuer(options.parentKey, grant) ||
            restrictions.status !== "verified" ||
            (grant.tier === "free") !== (restrictions.access === "free") ||
            JSON.stringify(grant.hiddenSources) !==
              JSON.stringify(restrictions.hiddenSources)
          )
            return result;
          const access = {
            credential: "unrestricted-server",
            tier: grant.tier,
            hiddenSources: [...restrictions.hiddenSources],
            visibleLimit: "unknown",
          } as const;
          const body = request.data;
          const completed = result.then(
            (answer) => ({ answer, receivedAt: options.now() }),
            () => null,
          );
          options.after(async () => {
            const value = await completed;
            if (
              !value ||
              value.answer.status !== 200 ||
              value.answer.isTimedOut ||
              value.receivedAt < sentAt ||
              shadowStart(options.start, value.receivedAt) !== start
            )
              return;
            const batch = projectAnsweredBatch(
              sentAt,
              { ...access, hiddenSources: [...access.hiddenSources] },
              body,
              value.answer.content,
            );
            const receipt = JSON.stringify({
              version: 1,
              path: "signed-in-ssr",
              sentAt,
              receivedAt: value.receivedAt,
              batch,
            });
            if (Buffer.byteLength(receipt) > SHADOW_BYTES) return;
            await options.store(start, sentAt, receipt);
          });
        } catch {
          // Observability cannot change an existing physical search.
        }
        return result;
      };
    },
  };
}
