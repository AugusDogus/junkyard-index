import { createHash, createCipheriv, pbkdf2Sync } from "node:crypto";
import { Schema } from "effect";
import type { AutoRecyclerDocument } from "./daily.ts";
import { arioLocationCode, ARIO_CUSTOMER_YARDS, AUTORECYCLER_LOOKUP_PREFIX } from "./yards.ts";
import template from "./inventory-search.json" with { type: "json" };

const app = "https://app.autorecycler.io";
const ario = "https://ario.autorecycler.io";
const api = "https://zqfzqcyteuemzbnwtmcr.supabase.co";

const directory =
  api +
  "/rest/v1/yards?select=id,slug,display_name,organization_id,address,city,state,website_url,phone,data&customer_facing_visible=eq.true";

const arioQuota = {
  intervalMs: 3601000,
  maximum: 48,
  afterResponseMs: 2200,
  default429Ms: 3600000,
} as const;

type Destination =
  | { kind: "ario-bootstrap"; quota: typeof arioQuota }
  | { kind: "ario-directory"; quota: typeof arioQuota }
  | { kind: "ario-ranks"; quota: typeof arioQuota; yards: readonly string[] }
  | { kind: "legacy-catalog" }
  | { kind: "legacy-organizations"; ids: readonly string[] };

export type AutoRecyclerPhysicalRequest = { url: string; scope: Destination } & (
  | { method: "GET"; init: RequestInit & { method: "GET"; body?: never } }
  | { method: "POST"; init: RequestInit & { method: "POST"; body: string } }
);

function digest(data: string) {
  return createHash("sha256").update(data).digest("hex");
}

export function autoRecyclerDocumentKey(request: AutoRecyclerDocument) {
  if (request.kind === "directory") return "ario/directory";

  if (request.kind === "ranks")
    return [
      "ario",
      request.phase,
      request.offset,
      digest(request.yards.map(arioLocationCode).join("\n")),
    ].join("/");

  if (request.kind === "organizations")
    return "legacy/organizations/" + digest(request.ids.join("\n"));

  return ["legacy", request.kind, request.asOf, request.before ?? "opening"].join("/");
}

export function autoRecyclerScope(request: AutoRecyclerDocument): Destination {
  if (request.kind === "ranks")
    return { kind: "ario-ranks", quota: arioQuota, yards: request.yards.map(arioLocationCode) };

  if (request.kind === "directory") return { kind: "ario-directory", quota: arioQuota };

  if (request.kind === "organizations") return { kind: "legacy-organizations", ids: request.ids };

  return { kind: "legacy-catalog" };
}

export function autoRecyclerLocalYards(scope: Destination) {
  if (scope.kind === "ario-ranks") return [...scope.yards].sort();

  if (scope.kind === "legacy-organizations")
    return scope.ids.map((id) => AUTORECYCLER_LOOKUP_PREFIX + id).sort();

  return [];
}

export function autoRecyclerDestination(request: AutoRecyclerDocument) {
  if (request.kind === "ranks")
    return { method: "POST", url: api + "/functions/v1/search-inventory" } as const;

  if (request.kind === "directory") return { method: "GET", url: directory } as const;

  return {
    method: "POST",
    url: app + "/elasticsearch/" + (request.kind === "organizations" ? "mget" : "msearch"),
  } as const;
}

function bubbleBody(plain: string, now: number) {
  const name = "autoscrapzen",
    timestamp = String(now),
    iv = String(Math.random());

  const encrypt = (key: string, nonce: string, data: string) => {
    const cipher = createCipheriv(
      "aes-256-cbc",
      pbkdf2Sync(key, name, 7, 32, "md5"),
      pbkdf2Sync(nonce, name, 7, 16, "md5"),
    );

    return Buffer.concat([cipher.update(data, "utf8"), cipher.final()]).toString("base64");
  };

  return JSON.stringify({
    z: encrypt(name + timestamp, iv, plain),
    y: encrypt(name, "po9", timestamp + "_1"),
    x: encrypt(name, "fl1", iv),
  });
}

const orgId = Schema.is(Schema.String.check(Schema.isPattern(/^\d+x\d+$/)));

function legacySearch(request: Extract<AutoRecyclerDocument, { kind: "freshness" | "legacy" }>) {
  const base = template.searches[0];

  if (!base || (request.before !== null && !orgId(request.before)))
    throw new Error("Invalid AutoRecycler legacy search cursor");

  const constraints: { key: string; value: string | number | boolean; constraint_type: string }[] =
    [
      { key: "deleted_boolean", value: true, constraint_type: "not equal" },
      { key: "visible_boolean", value: true, constraint_type: "equals" },
    ];

  if (request.before !== null)
    constraints.push({ key: "_id", value: request.before, constraint_type: "less than" });

  if (request.kind === "freshness")
    constraints.push(
      {
        key: "added_date_date",
        constraint_type: "greater than",
        value: request.asOf - 60 * 86400000 - 1,
      },
      { key: "added_date_date", constraint_type: "less than", value: request.asOf + 1 },
    );

  return {
    ...template,
    searches: [
      {
        ...base,
        constraints,
        sorts_list: [{ sort_field: "_id", descending: true }],
        from: 0,
        n: 400,
      },
    ],
  };
}

export function nativeAutoRecyclerRequest(
  request: AutoRecyclerDocument,
  publicKey: string | null,
  now: number,
): AutoRecyclerPhysicalRequest {
  if (request.kind === "ranks" || request.kind === "directory") {
    if (!publicKey || !/^sb_publishable_[\w-]+$/.test(publicKey))
      throw new Error("Ario public inventory bundle has no publishable key");

    const headers = {
      apikey: publicKey,
      "content-type": "application/json",
      accept: "application/json",
      origin: ario,
      referer: ario + "/",
    };

    if (request.kind === "directory")
      return {
        url: directory,
        method: "GET",
        scope: autoRecyclerScope(request),
        init: { method: "GET", headers, redirect: "manual" },
      };
    const yards = request.yards;

    if (
      !Number.isSafeInteger(request.offset) ||
      request.offset < 0 ||
      request.offset > 100000 ||
      request.offset % 100 !== 0 ||
      !yards.length ||
      new Set(yards.map((yard) => yard.id)).size !== yards.length ||
      yards.some(
        (yard) =>
          !ARIO_CUSTOMER_YARDS.some(
            (config) =>
              config.id === yard.id &&
              config.slug === yard.slug &&
              arioLocationCode(config) === arioLocationCode(yard),
          ),
      )
    )
      throw new Error("Invalid native AutoRecycler rank request");

    const body = JSON.stringify({
      yard_list: yards.map((yard) => yard.slug),
      per_yard_limit: 100,
      item_rank_offset: request.offset,
      start_year: null,
      end_year: null,
      input_make: null,
      input_model: null,
    });

    return {
      url: api + "/functions/v1/search-inventory",
      method: "POST",
      scope: autoRecyclerScope(request),
      init: { method: "POST", headers, body, redirect: "manual" },
    };
  }

  if (
    request.kind === "organizations" &&
    (!request.ids.length || request.ids.some((id) => !orgId(id)))
  )
    throw new Error("Invalid legacy organization IDs");
  const organizations = request.kind === "organizations";

  const payload = organizations
    ? { appname: "autoscrapzen", app_version: "live", ids: request.ids }
    : legacySearch(request);

  return {
    url: app + "/elasticsearch/" + (organizations ? "mget" : "msearch"),
    method: "POST",
    scope: autoRecyclerScope(request),
    init: {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: app,
        referer: app + "/buy",
      },
      body: bubbleBody(JSON.stringify(payload), now),
    },
  };
}

// Every request, including both browser bootstrap GETs, is sent by the same
// admitted transport. It owns quota, retry/cooldown and physical-attempt recording.
type Receive = (request: AutoRecyclerPhysicalRequest) => Promise<string>;

export async function discoverArioPublicKey(receive: Receive) {
  const get = (url: string) =>
    receive({
      url,
      method: "GET",
      scope: { kind: "ario-bootstrap", quota: arioQuota },
      init: { method: "GET", redirect: "manual" },
    });

  const html = await get(ario + "/");
  const bundle = /<script\b[^>]*\bsrc="(\/assets\/index-[\w-]+\.js)"/.exec(html)?.[1];

  if (!bundle) throw new Error("Ario index page has no native entry script");
  const key = /"(sb_publishable_[A-Za-z0-9_-]+)"/.exec(await get(ario + bundle))?.[1];

  if (!key) throw new Error("Ario entry script has no public inventory key");

  return key;
}
