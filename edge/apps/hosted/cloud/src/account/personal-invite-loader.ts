import type { PersonalInvitePayload } from "@junkyard-index/hosted-cloud-web/personal-invite";
import { SearchCard } from "@junkyard-index/inventory/search-card";
import { Effect, Option, Schema } from "effect";
import type { ViewerService } from "../infrastructure/account-worker.ts";
import type { InventoryReader } from "../infrastructure/api-worker.ts";
import { serializedResponseText, serializeRequestInit } from "../infrastructure/rpc-http.ts";

const SearchHitsResponse = Schema.Struct({
  hits: Schema.Array(SearchCard),
  nbHits: Schema.Number,
});

function buildAllYardTypesParams(entries: Record<string, string>): URLSearchParams {
  const params = new URLSearchParams(entries);
  params.append("yardTypes[]", "self_service");
  params.append("yardTypes[]", "full_service");
  params.set("sort", "newest");

  return params;
}

const emptySearchHits: typeof SearchHitsResponse.Type = { hits: [], nbHits: 0 };

const queryInventory = Effect.fnUntraced(function* (
  api: InventoryReader,
  originUrl: URL,
  params: URLSearchParams,
) {
  const target = new URL("/internal/dashboard-search", originUrl.origin);
  target.search = params.toString();

  const res = yield* api
    .readInventoryBuffered(serializeRequestInit(target, {}))
    .pipe(Effect.option);

  if (Option.isNone(res) || res.value.status !== 200) {
    return emptySearchHits;
  }

  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(SearchHitsResponse))(
    serializedResponseText(res.value),
  );

  if (Option.isNone(parsed)) {
    return emptySearchHits;
  }

  return parsed.value;
});

export const loadPersonalInvitePayload = Effect.fnUntraced(function* (
  token: string,
  originUrl: URL,
  account: ViewerService,
  api: InventoryReader,
): Effect.fn.Return<PersonalInvitePayload> {
  const profileOpt = yield* account.readPersonalInvite(token).pipe(Effect.option);

  if (Option.isNone(profileOpt) || profileOpt.value.kind === "invalid") {
    return { kind: "invalid" };
  }

  const profile = profileOpt.value;

  if (profile.savedSearch) {
    const exact = yield* queryInventory(
      api,
      originUrl,
      buildAllYardTypesParams({ q: profile.savedSearch.query }),
    );

    if (exact.nbHits > 0 || !profile.savedSearch.broaderQuery) {
      return {
        kind: "ready",
        segment: profile.segment,
        firstName: profile.firstName,
        isPaid: profile.isPaid,
        mode: "saved-search",
        focusLabel: profile.savedSearch.label,
        exactMatchesZero: exact.nbHits === 0,
        radiusMiles: null,
        origin: profile.origin,
        searchHref: "/search?" + new URLSearchParams({ q: profile.savedSearch.query }).toString(),
        matchCount: exact.nbHits,
        networkVehicles: profile.networkVehicles,
        networkYards: profile.networkYards,
        cards: exact.hits.slice(0, 6),
      };
    }

    const broader = yield* queryInventory(
      api,
      originUrl,
      buildAllYardTypesParams({ q: profile.savedSearch.broaderQuery }),
    );

    return {
      kind: "ready",
      segment: profile.segment,
      firstName: profile.firstName,
      isPaid: profile.isPaid,
      mode: "saved-search",
      focusLabel: profile.savedSearch.label,
      exactMatchesZero: true,
      radiusMiles: null,
      origin: profile.origin,
      searchHref:
        "/search?" + new URLSearchParams({ q: profile.savedSearch.broaderQuery }).toString(),
      matchCount: broader.nbHits,
      networkVehicles: profile.networkVehicles,
      networkYards: profile.networkYards,
      cards: broader.hits.slice(0, 6),
    };
  }

  if (profile.origin && profile.zip) {
    let radius = 100;

    let local = yield* queryInventory(
      api,
      originUrl,
      buildAllYardTypesParams({
        lat: String(profile.origin.lat),
        lng: String(profile.origin.lng),
        radius: String(radius),
      }),
    );

    if (local.nbHits === 0) {
      radius = 250;
      local = yield* queryInventory(
        api,
        originUrl,
        buildAllYardTypesParams({
          lat: String(profile.origin.lat),
          lng: String(profile.origin.lng),
          radius: String(radius),
        }),
      );
    }

    if (local.nbHits > 0) {
      return {
        kind: "ready",
        segment: profile.segment,
        firstName: profile.firstName,
        isPaid: profile.isPaid,
        mode: "local-zip",
        focusLabel: `ZIP ${profile.zip}`,
        exactMatchesZero: false,
        radiusMiles: radius,
        origin: profile.origin,
        searchHref:
          "/search?" +
          new URLSearchParams({
            lat: String(profile.origin.lat),
            lng: String(profile.origin.lng),
            radius: String(radius),
          }).toString(),
        matchCount: local.nbHits,
        networkVehicles: profile.networkVehicles,
        networkYards: profile.networkYards,
        cards: local.hits.slice(0, 6),
      };
    }
  }

  const fresh = yield* queryInventory(api, originUrl, buildAllYardTypesParams({}));

  return {
    kind: "ready",
    segment: profile.segment,
    firstName: profile.firstName,
    isPaid: profile.isPaid,
    mode: "network",
    focusLabel: null,
    exactMatchesZero: false,
    radiusMiles: null,
    origin: profile.origin,
    searchHref: "/search",
    matchCount: fresh.nbHits,
    networkVehicles: profile.networkVehicles,
    networkYards: profile.networkYards,
    cards: fresh.hits.slice(0, 6),
  };
});
