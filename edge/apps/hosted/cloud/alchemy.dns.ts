import * as dns from "@distilled.cloud/cloudflare/dns";
import * as ssl from "@distilled.cloud/cloudflare/ssl";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Schema, Stream } from "effect";

import RehearsalLive, { dnsRehearsalHostname, DnsRehearsal } from "./src/dns-rehearsal.ts";
import { stackState } from "./alchemy.state.ts";
import { Api } from "./src/infrastructure/api-worker.ts";
import { Marketing } from "./src/infrastructure/marketing-worker.ts";

const site = "junkyardindex.com";
const vercelOrigin = "172165563a0f1835.vercel-dns-017.com";
const owner = Config.schema(Schema.Literals(["vercel", "cloudflare"]), "JUNKYARD_DNS_OWNER");
const universalSsl = Config.Boolean("JUNKYARD_UNIVERSAL_SSL");

const existingApex = Effect.fnUntraced(function* (zoneId: string) {
  const records = yield* dns.listRecords
    .items({ zoneId, name: { exact: site } })
    .pipe(Stream.runCollect, Effect.orDie);

  const traffic = Array.from(records).filter(
    (record) =>
      record.name === site &&
      (record.type === "A" || record.type === "AAAA" || record.type === "CNAME"),
  );

  const [record] = traffic;

  if (traffic.length !== 1 || record?.type !== "CNAME" || record.content !== vercelOrigin)
    return yield* Effect.die(
      new Error(
        `Expected one apex CNAME to ${vercelOrigin} in ${site}. Check the Cloudflare DNS record before running the ingress stack.`,
      ),
    );

  return record;
});

const requireEdgeCertificate = Effect.fnUntraced(function* (zoneId: string, hostname: string) {
  const { result: packs } = yield* ssl.listCertificatePacks({ zoneId }).pipe(Effect.orDie);

  const coversHost = packs.some(
    (pack) =>
      pack.status === "active" &&
      (pack.hosts?.includes(hostname) ||
        (hostname === dnsRehearsalHostname && pack.hosts?.includes(`*.${site}`))),
  );

  if (!coversHost)
    return yield* Effect.die(
      new Error(
        `No active Cloudflare edge certificate covers ${hostname}. Keep its CNAME DNS-only until Cloudflare has issued and deployed the certificate.`,
      ),
    );
});

const manageUniversalSsl = Effect.fnUntraced(function* (zoneId: string) {
  const enabled = yield* universalSsl;

  if (!enabled) {
    const proxiedRecord = yield* dns.listRecords
      .items({ zoneId, proxied: true })
      .pipe(Stream.runHead, Effect.orDie);

    if (Option.isSome(proxiedRecord))
      return yield* Effect.die(
        new Error(`Cannot disable Universal SSL while ${proxiedRecord.value.name} is proxied.`),
      );
  }

  const setting = yield* Cloudflare.Ssl.UniversalSsl("UniversalSsl", { zoneId, enabled }).pipe(
    retain(),
  );

  return { universalSsl: setting.enabled, previousUniversalSsl: setting.initialEnabled };
});

export default Alchemy.Stack(
  "junkyard-index-dns",
  { providers: Cloudflare.providers(), state: stackState },
  Effect.gen(function* () {
    const stage = yield* Stage;

    if (stage !== "certificates" && stage !== "production" && stage !== "rehearsal")
      return yield* Effect.die(
        new Error("Use the certificates, rehearsal, or production DNS stage."),
      );
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const zone = yield* Cloudflare.Zone.findZoneByName({ accountId, name: site }).pipe(
      Effect.orDie,
    );

    if (!zone) return yield* Effect.die(new Error(`Cloudflare zone ${site} is missing.`));

    if (stage === "certificates") return yield* manageUniversalSsl(zone.id);

    const proxied = (yield* owner) === "cloudflare";
    const name = stage === "production" ? site : dnsRehearsalHostname;

    if (proxied) yield* requireEdgeCertificate(zone.id, name);

    const existing = stage === "production" ? yield* existingApex(zone.id) : undefined;

    const worker =
      stage === "production"
        ? yield* Cloudflare.Worker.ref(Marketing.LogicalId, {
            stack: "junkyard-index-rewrite",
            stage: "production",
          })
        : yield* DnsRehearsal.pipe(Effect.provide(RehearsalLive));

    const route = yield* Cloudflare.Workers.WorkerRoute("IngressRoute", {
      zoneId: zone.id,
      pattern: `https://${name}/*`,
      script: worker.workerName,
    });

    if (stage === "production") {
      const apiWorker = yield* Cloudflare.Worker.ref(Api.LogicalId, {
        stack: "junkyard-index-rewrite",
        stage: "production",
      });

      yield* Cloudflare.Workers.WorkerRoute("YardPhotoRoute", {
        zoneId: zone.id,
        pattern: `https://${name}/api/yard-photos/*`,
        script: apiWorker.workerName,
      });
    }

    const metadata: Pick<Cloudflare.DNS.RecordProps, "comment" | "tags"> = {};

    if (existing?.comment != null) metadata.comment = existing.comment;

    if (existing?.tags != null) metadata.tags = existing.tags;

    const dnsRecord = Cloudflare.DNS.Record("IngressRecord", {
      zoneId: route.zoneId,
      zoneName: site,
      name,
      type: "CNAME",
      content: vercelOrigin,
      proxied,
      ttl: proxied ? "1" : 60,
      ...metadata,
    });

    const record =
      stage === "production" ? yield* dnsRecord.pipe(adopt(), retain()) : yield* dnsRecord;

    return { hostname: record.name, recordId: record.recordId, routeId: route.routeId };
  }),
);
