import {
  factsBlock,
  linkSegment,
  mutedBlock,
  paragraphBlock,
  primaryButtonBlock,
  renderEmailLayout,
  textSegment,
} from "@junkyard-index/email";
import { formatUsd, type DeliveryPreference } from "@junkyard-index/hosted-cloud-web/bounties";
import { milesBetween } from "@junkyard-index/inventory/distance";
import { sourceDisplayNames } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { liveFormMailConfig } from "../forms/inbox.ts";
import { sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { bountyVehicleSelection } from "./bounty-search.ts";
import { inPickupArea, normalizeYardText, PICKUP_RADIUS_MILES, roughZip } from "./destination.ts";

const MAX_PULLER_ALERT_RECIPIENTS = 50;

export interface NewBountyAlertTarget {
  readonly id: string;
  readonly buyerUserId: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly preferredYard: string | null;
  readonly destinationZip: string;
  readonly destinationCity: string | null;
  readonly destinationState: string | null;
  readonly destinationLat: number | null;
  readonly destinationLng: number | null;
  readonly deliveryPreference: DeliveryPreference;
  readonly bountyCents: number;
  readonly platformFeeCents: number;
  readonly shippingCents: number;
}

export interface LiveDonorYard {
  readonly locationName: string;
  readonly locationCity: string;
  readonly stateAbbr: string;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly vehicleCount: number;
}

export interface RegisteredPullerCandidate {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly stateAbbr: string | null;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly frequentYards: string;
  readonly canShip: boolean;
  readonly emailAlertsEnabled: boolean;
}

interface MatchedPullerYard {
  readonly locationName: string;
  readonly locationCity: string;
  readonly stateAbbr: string;
  readonly distanceMiles: number | null;
  readonly vehicleCount: number;
}

export interface PullerBountyAlertMatch {
  readonly puller: RegisteredPullerCandidate;
  readonly matchedYards: readonly MatchedPullerYard[];
  readonly closestDistanceMiles: number | null;
  readonly matchedByFavoriteYard: boolean;
}

export interface PullerAlertEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** A buyer posted the request, or changed it so that it fits more pullers. */
type AlertCause = "posted" | "changed";

export type PullerEmailSender = (params: {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly idempotencyKey: string;
}) => Effect.Effect<void, unknown>;

function parseFavoriteYards(raw: string): readonly string[] {
  return raw
    .split(/[,;\n]+/u)
    .map(normalizeYardText)
    .filter((token) => token.length >= 4);
}

// A shared chain or generic name cannot identify a pickup branch from a distance.
function yardBlocklistKey(normalized: string): string {
  return normalized.replace(/\b(?:and|n)\b| /gu, "");
}

const nonspecificYardNames = new Set(
  [
    sourceDisplayNames.row52,
    sourceDisplayNames.pyp,
    sourceDisplayNames.pullapart,
    sourceDisplayNames.upullitne,
    sourceDisplayNames.gopullit,
    sourceDisplayNames.pullnsave,
    sourceDisplayNames.tearapart,
    sourceDisplayNames.wrenchapart,
    sourceDisplayNames.upullrparts,
    sourceDisplayNames.ipullupull,
    sourceDisplayNames.upullitwa,
    sourceDisplayNames.partsgalore,
    sourceDisplayNames.rtp,
    sourceDisplayNames.nvpap,
    sourceDisplayNames.vanderhaags,
    sourceDisplayNames.chesterfield,
    sourceDisplayNames.utpap,
    sourceDisplayNames.midway,
    sourceDisplayNames.fenix,
    sourceDisplayNames.pullsavewa,
    sourceDisplayNames.pickers,
    sourceDisplayNames.pickapartva,
    sourceDisplayNames.byot,
    sourceDisplayNames.harrys,
    sourceDisplayNames.upickitaz,
    "Pick-n-Pull",
    "PicknPull",
    "LKQ",
    "Pick Your Part",
    "Pull-A-Part",
    "U Pull It",
    "U-Pull-It Auto Parts",
    "U Pull Pay",
    "U Pull and Pay",
    "U Pick It",
    "Pic-A-Part",
    "BYOT",
    "Pick-A-Part",
    "Pick",
    "Pull",
    "Auto",
    "Auto Parts",
    "Auto Recyclers",
    "Auto Salvage",
    "Used Auto Parts",
    "Salvage",
    "Salvage Yard",
    "Junkyard",
  ]
    .map(normalizeYardText)
    .map(yardBlocklistKey),
);

function yardMatchesFavorite(
  yardName: string,
  favorites: readonly string[],
  allowPartial: boolean,
): boolean {
  const normalized = normalizeYardText(yardName);

  if (normalized.length < 4) return false;

  if (allowPartial === false) {
    return (
      favorites.includes(normalized) &&
      nonspecificYardNames.has(yardBlocklistKey(normalized)) === false
    );
  }

  return favorites.some((fav) => normalized.includes(fav) || fav.includes(normalized));
}

function requiresPickup(bounty: NewBountyAlertTarget, puller: RegisteredPullerCandidate) {
  return (
    bounty.deliveryPreference === "local_pickup" ||
    (bounty.deliveryPreference === "either" && puller.canShip === false)
  );
}

export function matchPullersForBounty(
  bounty: NewBountyAlertTarget,
  donorYards: readonly LiveDonorYard[],
  pullers: readonly RegisteredPullerCandidate[],
  options?: {
    readonly radiusMiles?: number;
    readonly maxRecipients?: number;
  },
): readonly PullerBountyAlertMatch[] {
  const radiusMiles = options?.radiusMiles ?? PICKUP_RADIUS_MILES;
  const maxRecipients = options?.maxRecipients ?? MAX_PULLER_ALERT_RECIPIENTS;
  const destState = bounty.destinationState?.trim().toUpperCase() || null;

  const pickupYards =
    bounty.deliveryPreference === "ship_to_me"
      ? []
      : donorYards.filter((yard) => inPickupArea(bounty, yard, radiusMiles));

  const matches: PullerBountyAlertMatch[] = [];

  for (const puller of pullers) {
    if (puller.userId === bounty.buyerUserId) continue;

    if (!puller.emailAlertsEnabled) continue;

    if (!puller.email.trim()) continue;

    if (bounty.deliveryPreference === "ship_to_me" && !puller.canShip) continue;

    const pullerState = puller.stateAbbr?.trim().toUpperCase() || null;

    const pickupOnly = requiresPickup(bounty, puller);

    const distanceTo = (lat: number | null, lng: number | null) => {
      if (puller.lat === null || puller.lng === null || lat === null || lng === null) {
        return { distanceMiles: null, withinRadius: false };
      }

      const miles = milesBetween({ lat: puller.lat, lng: puller.lng }, { lat, lng });
      const distanceMiles = Math.round(miles);

      return { distanceMiles, withinRadius: (pickupOnly ? miles : distanceMiles) <= radiusMiles };
    };

    const destination = distanceTo(bounty.destinationLat, bounty.destinationLng);

    const byDestinationState = Boolean(
      pullerState &&
      pullerState === destState &&
      (pickupOnly ? destination.distanceMiles === null : bounty.deliveryPreference === "either"),
    );

    const favorites = parseFavoriteYards(puller.frequentYards);
    const matchedYards: MatchedPullerYard[] = [];
    const favoriteYards = new Set<string>();
    const allowPartial = pickupOnly === false || destination.withinRadius;
    let closestDistanceMiles = destination.withinRadius ? destination.distanceMiles : null;

    for (const yard of pickupOnly ? pickupYards : donorYards) {
      const { distanceMiles, withinRadius } = distanceTo(yard.lat, yard.lng);

      const byFavorite = yardMatchesFavorite(
        yard.locationName,
        favorites,
        allowPartial || withinRadius,
      );

      const yardState = yard.stateAbbr.trim().toUpperCase();

      // A yard with no coordinates cannot override a known long trip to the buyer.
      const byState =
        pullerState === yardState &&
        (pickupOnly === false ||
          (distanceMiles === null &&
            (destination.distanceMiles === null || destination.withinRadius)));

      if (byFavorite) favoriteYards.add(yard.locationName);

      if (withinRadius || byFavorite || byState) {
        matchedYards.push({
          locationName: yard.locationName,
          locationCity: yard.locationCity,
          stateAbbr: yard.stateAbbr,
          distanceMiles,
          vehicleCount: yard.vehicleCount,
        });

        if (distanceMiles === null) continue;
        closestDistanceMiles = Math.min(closestDistanceMiles ?? distanceMiles, distanceMiles);
      }
    }

    const preferredMatch = Boolean(
      bounty.preferredYard && yardMatchesFavorite(bounty.preferredYard, favorites, allowPartial),
    );

    const matched =
      matchedYards.length > 0 || destination.withinRadius || byDestinationState || preferredMatch;

    if (matched === false) continue;

    matchedYards.sort((a, b) => {
      const aFav = favoriteYards.has(a.locationName) ? 0 : 1;
      const bFav = favoriteYards.has(b.locationName) ? 0 : 1;

      if (aFav !== bFav) return aFav - bFav;

      const aDist = a.distanceMiles ?? 99999;
      const bDist = b.distanceMiles ?? 99999;

      if (aDist !== bDist) return aDist - bDist;

      return b.vehicleCount - a.vehicleCount;
    });

    matches.push({
      puller,
      matchedYards: matchedYards.slice(0, 3),
      closestDistanceMiles,
      matchedByFavoriteYard: preferredMatch || favoriteYards.size > 0,
    });
  }

  matches.sort((a, b) => {
    if (a.matchedByFavoriteYard !== b.matchedByFavoriteYard) {
      return a.matchedByFavoriteYard ? -1 : 1;
    }

    const aDist = a.closestDistanceMiles ?? 99999;
    const bDist = b.closestDistanceMiles ?? 99999;

    if (aDist !== bDist) return aDist - bDist;

    return a.puller.userId.localeCompare(b.puller.userId);
  });

  return matches.slice(0, maxRecipients);
}

export function formatNewBountyPullerAlertEmail(
  bounty: NewBountyAlertTarget,
  match: PullerBountyAlertMatch,
  nationwideDonors: number,
  cause: AlertCause = "posted",
): PullerAlertEmail {
  const yearLabel =
    bounty.yearMin === bounty.yearMax
      ? String(bounty.yearMin)
      : `${bounty.yearMin}-${bounty.yearMax}`;

  const vehicleLabel = `${yearLabel} ${bounty.make} ${bounty.model}`;
  const netPayoutCents = Math.max(0, bounty.bountyCents - bounty.platformFeeCents);
  const netPayoutLabel = formatUsd(netPayoutCents);

  const pickupOnly = requiresPickup(bounty, match.puller);

  const totalMatchingDonors = pickupOnly
    ? match.matchedYards.reduce((sum, yard) => sum + yard.vehicleCount, 0)
    : nationwideDonors;

  const shipping = pickupOnly ? 0 : bounty.shippingCents;
  const delivery = pickupOnly ? "local pickup only" : "local pickup or shipping TBD";

  const payoutLine =
    shipping > 0
      ? `You earn ${netPayoutLabel} + ${formatUsd(shipping)} shipping (after 15% Junkyard Index fee).`
      : `You earn ${netPayoutLabel} (after 15% Junkyard Index fee, ${delivery}).`;

  const subject = `${cause === "posted" ? "New part request" : "Part request"}: ${netPayoutLabel} net for ${vehicleLabel} ${bounty.partName}`;
  const bountyUrl = `https://junkyardindex.com/bounties?bounty=${bounty.id}`;
  const manageUrl = "https://junkyardindex.com/bounties?action=become-puller";

  const yardLines = match.matchedYards.map((yard) => {
    const place = [yard.locationCity, yard.stateAbbr].filter(Boolean).join(", ");
    const dist = yard.distanceMiles !== null ? `, ${yard.distanceMiles} mi` : "";

    return `${yard.locationName}${place ? ` (${place}${dist})` : ""}`;
  });

  const yardIntro = pickupOnly ? "at" : "in yards, including";

  const donorLine =
    totalMatchingDonors > 0
      ? yardLines.length > 0
        ? `Live matching donors: ${totalMatchingDonors} car${totalMatchingDonors === 1 ? "" : "s"} ${yardIntro} ${yardLines.join("; ")}.`
        : `Live matching donors: ${totalMatchingDonors} car${totalMatchingDonors === 1 ? "" : "s"} currently indexed in yards.`
      : `Destination: ${[bounty.destinationCity, bounty.destinationState].filter(Boolean).join(", ") || roughZip(bounty.destinationZip)}.`;

  const introSentence =
    cause === "posted"
      ? "A new part request matches your area on Junkyard Index:"
      : "A buyer changed how their part can be delivered, and the request now matches you on Junkyard Index:";

  const lines = [
    `Hi ${match.puller.displayName},`,
    "",
    introSentence,
    `Part: ${bounty.partName}`,
    `Vehicle: ${vehicleLabel}`,
    payoutLine,
    donorLine,
    "",
    `View the request and submit an offer: ${bountyUrl}`,
    "",
    `You can pause or update puller alert emails anytime in your puller profile: ${manageUrl}`,
  ];

  const text = lines.join("\n");

  const payoutFactValue =
    shipping > 0 ? `${netPayoutLabel} + ${formatUsd(shipping)} shipping` : netPayoutLabel;

  const donorFact =
    totalMatchingDonors > 0
      ? {
          label: "Matching donors",
          value:
            yardLines.length > 0
              ? `${totalMatchingDonors} car${totalMatchingDonors === 1 ? "" : "s"} (${yardLines.join("; ")})`
              : `${totalMatchingDonors} car${totalMatchingDonors === 1 ? "" : "s"} indexed`,
        }
      : {
          label: "Destination",
          value:
            [bounty.destinationCity, bounty.destinationState].filter(Boolean).join(", ") ||
            roughZip(bounty.destinationZip),
        };

  const html = renderEmailLayout({
    preview: `${netPayoutLabel} net for ${vehicleLabel} ${bounty.partName}`,
    heading: cause === "posted" ? "New part request near you" : "Part request updated near you",
    blocks: [
      paragraphBlock([
        textSegment(
          `Hi ${match.puller.displayName}, ${
            cause === "posted"
              ? "a new part request matches your area on Junkyard Index."
              : "a buyer changed how their part can be delivered, and the request now matches you on Junkyard Index."
          }`,
        ),
      ]),
      factsBlock([
        { label: "Part", value: bounty.partName },
        { label: "Vehicle", value: vehicleLabel },
        { label: "You earn", value: payoutFactValue },
        donorFact,
      ]),
      mutedBlock([
        textSegment(
          shipping > 0
            ? "Payout is net after the 15% Junkyard Index fee."
            : `Payout is net after the 15% Junkyard Index fee (${delivery}).`,
        ),
      ]),
      primaryButtonBlock("View request", bountyUrl),
    ],
    footer: [
      {
        segments: [
          textSegment("You can pause or update puller alert emails anytime in your "),
          linkSegment("puller profile", manageUrl),
          textSegment("."),
        ],
      },
    ],
  });

  return { subject, text, html };
}

const CreatedBountyRow = Schema.Struct({
  id: Schema.String,
  buyer_user_id: Schema.String,
  part_name: Schema.String,
  year_min: Schema.Int,
  year_max: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  preferred_yard: Schema.NullOr(Schema.String),
  destination_zip: Schema.String,
  destination_city: Schema.NullOr(Schema.String),
  destination_state: Schema.NullOr(Schema.String),
  destination_lat: Schema.NullOr(Schema.Number),
  destination_lng: Schema.NullOr(Schema.Number),
  delivery_preference: Schema.Literals(["ship_to_me", "local_pickup", "either"]),
  bounty_cents: Schema.Int,
  platform_fee_cents: Schema.Int,
  shipping_cents: Schema.Int,
});

const LiveDonorYardRow = Schema.Struct({
  location_name: Schema.String,
  location_city: Schema.String,
  state_abbr: Schema.String,
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  vehicle_count: Schema.Int,
});

const PullerCandidateRow = Schema.Struct({
  user_id: Schema.String,
  email: Schema.String,
  display_name: Schema.String,
  state_abbr: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  frequent_yards: Schema.String,
  can_ship: Schema.Boolean,
  email_alerts_enabled: Schema.Boolean,
});

const findPullersForBounty = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [bountyRow] = yield* Schema.decodeUnknownEffect(Schema.Array(CreatedBountyRow))(
    yield* sql`SELECT
      id::text AS id,
      buyer_user_id,
      part_name,
      year_min,
      year_max,
      make,
      model,
      preferred_yard,
      destination_zip,
      destination_city,
      destination_state,
      destination_lat,
      destination_lng,
      delivery_preference,
      bounty_cents,
      platform_fee_cents,
      shipping_cents
    FROM bounties.bounty
    WHERE id = ${bountyId}::uuid
    LIMIT 1`,
  );

  if (!bountyRow) return null;

  const bounty: NewBountyAlertTarget = {
    id: bountyRow.id,
    buyerUserId: bountyRow.buyer_user_id,
    partName: bountyRow.part_name,
    yearMin: bountyRow.year_min,
    yearMax: bountyRow.year_max,
    make: bountyRow.make,
    model: bountyRow.model,
    preferredYard: bountyRow.preferred_yard,
    destinationZip: bountyRow.destination_zip,
    destinationCity: bountyRow.destination_city,
    destinationState: bountyRow.destination_state,
    destinationLat: bountyRow.destination_lat,
    destinationLng: bountyRow.destination_lng,
    deliveryPreference: bountyRow.delivery_preference,
    bountyCents: bountyRow.bounty_cents,
    platformFeeCents: bountyRow.platform_fee_cents,
    shippingCents: bountyRow.shipping_cents,
  };

  // A failed read costs the donor yards, and pullers near the destination are still told.
  const readDonorYards = Effect.gen(function* () {
    const base = yield* bountyVehicleSelection({
      yearMin: bounty.yearMin,
      yearMax: bounty.yearMax,
      make: bounty.make,
      model: bounty.model,
    });

    const where = base.filtered
      ? sql`${base.where} AND (card->>'isMissing')::boolean IS NOT TRUE`
      : sql`WHERE (card->>'isMissing')::boolean IS NOT TRUE`;

    const destState = bounty.destinationState?.trim().toUpperCase() || null;

    // The cosine of the central angle is largest for the nearest yard.
    return yield* Schema.decodeUnknownEffect(Schema.Array(LiveDonorYardRow))(
      yield* sql`SELECT * FROM (
          SELECT
            coalesce(card->>'locationName', '') AS location_name,
            coalesce(card->>'locationCity', '') AS location_city,
            coalesce(card->>'stateAbbr', '') AS state_abbr,
            (card #>> '{_geoloc,lat}')::float8 AS lat,
            (card #>> '{_geoloc,lng}')::float8 AS lng,
            count(*)::int AS vehicle_count
          FROM search.vehicle
          ${where}
          GROUP BY 1, 2, 3, 4, 5
        ) AS yards
        ORDER BY
          sin(radians(${bounty.destinationLat}::float8)) * sin(radians(lat)) +
          cos(radians(${bounty.destinationLat}::float8)) * cos(radians(lat)) *
          cos(radians(lng - ${bounty.destinationLng}::float8)) DESC NULLS LAST,
          (upper(trim(state_abbr)) = ${destState}::text) DESC,
          vehicle_count DESC, location_name ASC, location_city, state_abbr, lat, lng
        LIMIT 1000`,
    );
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read donor yards for puller alerts", {
        bountyId,
        error: String(error),
      }),
    ),
    Effect.orElseSucceed(() => []),
  );

  const [yardRows, pullerRows] = yield* Effect.all(
    [
      readDonorYards,
      Schema.decodeUnknownEffect(Schema.Array(PullerCandidateRow))(
        yield* sql`SELECT
          p.user_id,
          u.email,
          p.display_name,
          p.state_abbr,
          p.lat,
          p.lng,
          p.frequent_yards,
          p.can_ship,
          coalesce((to_jsonb(p)->>'email_alerts_enabled')::boolean, true) AS email_alerts_enabled
        FROM bounties.puller_profile p
        JOIN auth."user" u ON u.id = p.user_id
        WHERE p.user_id <> ${bounty.buyerUserId}
          AND coalesce((to_jsonb(p)->>'email_alerts_enabled')::boolean, true) IS TRUE
          AND u.email IS NOT NULL
          AND length(trim(u.email)) > 0
        ORDER BY p.updated_at DESC
        LIMIT 500`,
      ).pipe(Effect.orElseSucceed(() => [])),
    ],
    { concurrency: "unbounded" },
  );

  const donorYards: readonly LiveDonorYard[] = yardRows.map((row) => ({
    locationName: row.location_name,
    locationCity: row.location_city,
    stateAbbr: row.state_abbr,
    lat: row.lat,
    lng: row.lng,
    vehicleCount: row.vehicle_count,
  }));

  const pullers: readonly RegisteredPullerCandidate[] = pullerRows.map((row) => ({
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    stateAbbr: row.state_abbr,
    lat: row.lat,
    lng: row.lng,
    frequentYards: row.frequent_yards,
    canShip: row.can_ship,
    emailAlertsEnabled: row.email_alerts_enabled,
  }));

  const totalMatchingDonors = donorYards.reduce((sum, yard) => sum + yard.vehicleCount, 0);

  return { bounty, donorYards, pullers, totalMatchingDonors };
});

type PullersFound = NonNullable<Effect.Success<ReturnType<typeof findPullersForBounty>>>;

const ToldRow = Schema.Struct({ puller_user_id: Schema.String });

const toldAbout = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(ToldRow))(
    yield* sql`SELECT puller_user_id FROM bounties.puller_alert
      WHERE bounty_id = ${bountyId}::uuid`,
  );

  return new Set(rows.map((row) => row.puller_user_id));
});

const changedToday = (bountyId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const recent = yield* sql`SELECT 1 FROM bounties.puller_alert
      WHERE bounty_id = ${bountyId}::uuid AND cause = 'changed'
        AND created_at > now() - interval '24 hours' LIMIT 1`;

    return recent.length > 0;
  });

/** Remembers who is told. Returns only those it did not know yet. */
const remember = Effect.fnUntraced(function* (
  bountyId: string,
  pullerIds: readonly string[],
  cause: AlertCause,
) {
  const sql = yield* SqlClient.SqlClient;

  const added = yield* Schema.decodeUnknownEffect(Schema.Array(ToldRow))(
    yield* sql`INSERT INTO bounties.puller_alert (bounty_id, puller_user_id, cause)
      SELECT ${bountyId}::uuid, id, ${cause}
      FROM jsonb_array_elements_text(${JSON.stringify(pullerIds)}::jsonb) AS id
      ON CONFLICT DO NOTHING
      RETURNING puller_user_id`,
  );

  return new Set(added.map((row) => row.puller_user_id));
});

const forget = Effect.fnUntraced(function* (bountyId: string, pullerId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DELETE FROM bounties.puller_alert
    WHERE bounty_id = ${bountyId}::uuid AND puller_user_id = ${pullerId}`;
});

const idsOf = (matches: readonly PullerBountyAlertMatch[]) =>
  matches.map(({ puller }) => puller.userId);

const productionSender = Effect.map(
  liveFormMailConfig,
  Option.map(
    (mail): PullerEmailSender =>
      ({ to, ...email }) =>
        sendNightmailEmail({
          apiKey: mail.nightmailApiKey,
          baseUrl: mail.baseUrl,
          from: `Junkyard Index Bounties <${mail.fromEmail}>`,
          to: [to],
          ...email,
        }),
  ),
);

/**
 * A new request remembers each puller once their email went out, so a post that was interrupted and sent
 * again tells the rest. A change was remembered before, because that is what limits it to one round a day.
 */
const sendAlerts = Effect.fnUntraced(function* (
  { bounty, totalMatchingDonors }: PullersFound,
  matches: readonly PullerBountyAlertMatch[],
  cause: AlertCause,
  sender: PullerEmailSender,
) {
  const sent = yield* Effect.forEach(
    matches,
    ({ puller, ...match }) =>
      sender({
        to: puller.email,
        ...formatNewBountyPullerAlertEmail(
          bounty,
          { puller, ...match },
          totalMatchingDonors,
          cause,
        ),
        // The mail service drops a second email with the same key.
        idempotencyKey: `puller-bounty-alert:${bounty.id}:${puller.userId}`,
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logError("Failed to send puller alert email", {
            bountyId: bounty.id,
            pullerUserId: puller.userId,
            cause,
            error: String(error),
          }).pipe(Effect.as(false)),
        ),
        Effect.tap((arrived) => {
          if (cause === "posted")
            return arrived
              ? remember(bounty.id, [puller.userId], cause).pipe(Effect.ignore)
              : Effect.void;

          return arrived ? Effect.void : forget(bounty.id, puller.userId).pipe(Effect.ignore);
        }),
      ),
    { concurrency: 5 },
  );

  const arrived = sent.filter(Boolean).length;

  return { attempted: matches.length, sent: arrived, failed: matches.length - arrived };
});

const NOBODY = { attempted: 0, sent: 0, failed: 0 } as const;

/**
 * Tells the pullers a changed delivery opens the request to, and nobody who was told before. At most one
 * round goes out for a request in 24 hours, so changing it back and forth cannot be used to send email.
 * When we cannot tell who was told, nobody is.
 */
export const notifyPullersOfChange = Effect.fnUntraced(
  function* (bountyId: string, before: DeliveryPreference, customSender?: PullerEmailSender) {
    const sql = yield* SqlClient.SqlClient;
    const sender = customSender ?? Option.getOrNull(yield* productionSender);

    // Checked first, so a change that can tell nobody does not search for matching cars.
    if (!sender || (yield* changedToday(bountyId))) return NOBODY;

    const found = yield* findPullersForBounty(bountyId);

    if (!found || found.bounty.deliveryPreference === before) return NOBODY;

    const { bounty, donorYards, pullers } = found;
    const everyone = { maxRecipients: pullers.length };

    // Requests from before we kept a list told everyone they matched when they were posted.
    const matchedBefore = new Set(
      idsOf(
        matchPullersForBounty(
          { ...bounty, deliveryPreference: before },
          donorYards,
          pullers,
          everyone,
        ),
      ),
    );

    const told = yield* toldAbout(bountyId);

    const opened = matchPullersForBounty(bounty, donorYards, pullers, everyone)
      .filter(({ puller }) => !matchedBefore.has(puller.userId) && !told.has(puller.userId))
      .slice(0, MAX_PULLER_ALERT_RECIPIENTS);

    if (opened.length === 0) return NOBODY;

    const claimed = yield* sql.withTransaction(
      Effect.gen(function* () {
        // Two changes at once take turns here, so the second sees the round of the first.
        yield* sql`SELECT 1 FROM bounties.bounty WHERE id = ${bountyId}::uuid FOR UPDATE`;

        if (yield* changedToday(bountyId)) return new Set<string>();

        return yield* remember(bountyId, idsOf(opened), "changed");
      }),
    );

    return yield* sendAlerts(
      found,
      opened.filter(({ puller }) => claimed.has(puller.userId)),
      "changed",
      sender,
    );
  },
  (effect, bountyId) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logError("Pullers were not told about a changed bounty", {
          bountyId,
          error: String(error),
        }).pipe(Effect.as(NOBODY)),
      ),
    ),
);

export const notifyMatchingPullersForNewBounty = Effect.fnUntraced(function* (
  bountyId: string,
  customSender?: PullerEmailSender,
) {
  const sender = customSender ?? Option.getOrNull(yield* productionSender);

  if (!sender) return NOBODY;

  const found = yield* findPullersForBounty(bountyId).pipe(
    Effect.catch((error) =>
      Effect.logError("Failed to find matching pullers for new bounty", {
        bountyId,
        error: String(error),
      }).pipe(Effect.as(null)),
    ),
  );

  if (!found) return NOBODY;

  const matches = matchPullersForBounty(found.bounty, found.donorYards, found.pullers);

  // A new request must reach pullers even when the list of who was told cannot be read.
  const told = yield* toldAbout(bountyId).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not read which pullers were told about a new bounty", {
        bountyId,
        error: String(error),
      }).pipe(Effect.as(new Set<string>())),
    ),
  );

  return yield* sendAlerts(
    found,
    matches.filter(({ puller }) => !told.has(puller.userId)),
    "posted",
    sender,
  );
});
