import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

export const dnsRehearsalHostname = "dns-cutover-rehearsal.junkyardindex.com";

export class DnsRehearsal extends Cloudflare.Worker<DnsRehearsal, {}>()("DnsRehearsal") {}

export default DnsRehearsal.make(
  {
    main: import.meta.url,
    workersDev: false,
    compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
  },
  Effect.succeed({
    fetch: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.originalUrl);
      const headers = { "cache-control": "no-store" };

      if (
        url.origin !== `https://${dnsRehearsalHostname}` ||
        url.pathname !== "/.well-known/dns-cutover-rehearsal" ||
        request.method !== "GET"
      )
        return HttpServerResponse.empty({ status: 404, headers });

      return HttpServerResponse.text(url.hostname, { headers });
    }),
  }),
);
