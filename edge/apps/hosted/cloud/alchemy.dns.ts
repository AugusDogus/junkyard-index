import * as dns from "@distilled.cloud/cloudflare/dns";
import * as ssl from "@distilled.cloud/cloudflare/ssl";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Stream } from "effect";

import RehearsalLive, { dnsRehearsalHostname, DnsRehearsal } from "./src/dns-rehearsal.ts";
import { stackState } from "./alchemy.state.ts";
import { Api } from "./src/infrastructure/api-worker.ts";
import { Marketing } from "./src/infrastructure/marketing-worker.ts";

const site = "junkyardindex.com";
const wwwSite = `www.${site}`;
const workerOrigin = "100::";
const universalSsl = Config.Boolean("JUNKYARD_UNIVERSAL_SSL");

const existingWorkerRecord = Effect.fnUntraced(function* (zoneId: string, hostname: string) {
  const records = yield* dns.listRecords
    .items({ zoneId, name: { exact: hostname } })
    .pipe(Stream.runCollect, Effect.orDie);

  const traffic = Array.from(records).filter(
    (record) =>
      record.name === hostname &&
      (record.type === "A" || record.type === "AAAA" || record.type === "CNAME"),
  );

  const [record] = traffic;

  if (traffic.length !== 1 || record?.type !== "AAAA" || record.content !== workerOrigin)
    return yield* Effect.die(
      new Error(
        `Expected one proxied AAAA record to ${workerOrigin} for ${hostname}. Check the Cloudflare DNS record before running the ingress stack.`,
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
        (hostname.endsWith(`.${site}`) && pack.hosts?.includes(`*.${site}`))),
  );

  if (!coversHost)
    return yield* Effect.die(
      new Error(
        `No active Cloudflare edge certificate covers ${hostname}. Wait for Cloudflare to issue and deploy the certificate.`,
      ),
    );
});

const recordMetadata = (
  record:
    | {
        readonly comment?: string | null | undefined;
        readonly tags?: ReadonlyArray<string> | null | undefined;
      }
    | undefined,
): Pick<Cloudflare.DNS.RecordProps, "comment" | "tags"> => {
  const metadata: Pick<Cloudflare.DNS.RecordProps, "comment" | "tags"> = {};

  if (record?.comment != null) metadata.comment = record.comment;

  if (record?.tags != null) metadata.tags = [...record.tags];

  return metadata;
};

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

    const name = stage === "production" ? site : dnsRehearsalHostname;

    yield* requireEdgeCertificate(zone.id, name);

    const existing =
      stage === "production" ? yield* existingWorkerRecord(zone.id, site) : undefined;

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

    const dnsRecord = Cloudflare.DNS.Record("IngressRecord", {
      zoneId: route.zoneId,
      zoneName: site,
      name,
      type: "AAAA",
      content: workerOrigin,
      proxied: true,
      ttl: "1",
      ...recordMetadata(existing),
    });

    const record =
      stage === "production" ? yield* dnsRecord.pipe(adopt(), retain()) : yield* dnsRecord;

    if (stage === "production") {
      yield* requireEdgeCertificate(zone.id, wwwSite);

      const existingWww = yield* existingWorkerRecord(zone.id, wwwSite);

      const apiWorker = yield* Cloudflare.Worker.ref(Api.LogicalId, {
        stack: "junkyard-index-rewrite",
        stage: "production",
      });

      yield* Cloudflare.Workers.WorkerRoute("YardPhotoRoute", {
        zoneId: zone.id,
        pattern: `https://${name}/api/yard-photos/*`,
        script: apiWorker.workerName,
      });

      const wwwRoute = yield* Cloudflare.Workers.WorkerRoute("WwwRoute", {
        zoneId: zone.id,
        pattern: `${wwwSite}/*`,
        script: worker.workerName,
      });

      const wwwRecord = yield* Cloudflare.DNS.Record("WwwRecord", {
        zoneId: wwwRoute.zoneId,
        zoneName: site,
        name: wwwSite,
        type: "AAAA",
        content: workerOrigin,
        proxied: true,
        ttl: "1",
        ...recordMetadata(existingWww),
      }).pipe(adopt(), retain());

      return {
        hostname: record.name,
        recordId: record.recordId,
        routeId: route.routeId,
        wwwHostname: wwwRecord.name,
        wwwRecordId: wwwRecord.recordId,
        wwwRouteId: wwwRoute.routeId,
      };
    }

    return { hostname: record.name, recordId: record.recordId, routeId: route.routeId };
  }),
);
