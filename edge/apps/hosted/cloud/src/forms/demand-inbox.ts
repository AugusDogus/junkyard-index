import {
  factsBlock,
  neutralCalloutBlock,
  renderEmailLayout,
  textSegment,
} from "@junkyard-index/email";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";
import {
  normalizedReferenceVin,
  type PartPullRequest,
  type ProWaitlist,
  type PullerApplication,
} from "./demand-input.ts";
import { liveFormMailConfig } from "./inbox.ts";

const IdRows = Schema.Array(Schema.Struct({ id: Schema.String.check(Schema.isUUID(4)) }));

function sanitizeSubject(text: string): string {
  return text
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, 120);
}

const optionalText = (value: string | undefined) => {
  const trimmed = value?.trim();

  return trimmed ? trimmed : null;
};

export const receiveProWaitlist = Effect.fnUntraced(function* (
  input: typeof ProWaitlist.Type,
  userId: string | null,
  rateKey: string,
  transport: typeof fetch = fetch,
) {
  const sql = yield* SqlClient.SqlClient;
  const donorFocus = optionalText(input.donorFocus);

  const id = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${rateKey}, 11))`;

      const rows = yield* sql`INSERT INTO demand.pro_waitlist
        (user_id, email, role, target_price, top_feature, donor_focus, source_page, rate_key)
        SELECT ${userId}, ${input.email}, ${input.role}, ${input.targetPrice}, ${input.topFeature},
          ${donorFocus}, ${input.sourcePage}, ${rateKey}
        WHERE (SELECT COUNT(*) FROM demand.pro_waitlist
          WHERE rate_key = ${rateKey} AND received_at > clock_timestamp() - interval '1 hour') < 5
        RETURNING id`;

      const ids = yield* Schema.decodeUnknownEffect(IdRows)(rows);

      return ids[0]?.id ?? null;
    }),
  );

  if (id !== null) {
    const mail = yield* liveFormMailConfig;

    if (Option.isSome(mail)) {
      yield* sendNightmailEmail(
        {
          apiKey: mail.value.nightmailApiKey,
          baseUrl: mail.value.baseUrl,
          from: `Junkyard Index Pro <${mail.value.fromEmail}>`,
          to: [mail.value.contactEmail],
          replyTo: [input.email],
          subject: `Pro Waitlist: ${sanitizeSubject(input.role)} (${input.targetPrice})`,
          text: [
            `Email: ${input.email}`,
            `Role: ${input.role}`,
            `Target price: ${input.targetPrice}`,
            `Top feature: ${input.topFeature}`,
            `Donor focus: ${donorFocus ?? "(none)"}`,
            `Source page: ${input.sourcePage}`,
            `User ID: ${userId ?? "(guest)"}`,
            `Request ID: ${id}`,
          ].join("\n"),
          html: renderEmailLayout({
            preview: `Pro waitlist: ${input.role} (${input.targetPrice})`,
            heading: "New Pro / Flipper waitlist signup",
            blocks: [
              factsBlock([
                { label: "Email", value: input.email },
                { label: "Role", value: input.role },
                { label: "Target price", value: input.targetPrice },
                { label: "Top feature", value: input.topFeature },
                { label: "Donor focus", value: donorFocus ?? "(none)" },
                { label: "Source page", value: input.sourcePage },
                { label: "User ID", value: userId ?? "(guest)" },
                { label: "Request ID", value: id },
              ]),
            ],
            footer: [
              {
                segments: [textSegment("Reply directly to this email to follow up.")],
              },
            ],
          }),
        },
        transport,
      ).pipe(Effect.ignore);

      yield* emitOpsWebhook(
        {
          event: "form.pro_waitlist",
          key: id,
          data: {
            requestId: id,
            role: input.role,
            targetPrice: input.targetPrice,
            topFeature: input.topFeature,
          },
        },
        transport,
      );
    }
  }

  return id;
});

export const receivePartPullRequest = Effect.fnUntraced(function* (
  input: typeof PartPullRequest.Type,
  userId: string | null,
  rateKey: string,
  transport: typeof fetch = fetch,
) {
  const sql = yield* SqlClient.SqlClient;
  const referenceVin = normalizedReferenceVin(input.referenceVin);
  const notes = optionalText(input.notes);

  const id = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${rateKey}, 12))`;

      const rows = yield* sql`INSERT INTO demand.part_pull_request
        (user_id, requester_name, requester_email, vehicle_summary, part_needed, destination_zip,
         budget_range, delivery_preference, reference_vin, notes, rate_key)
        SELECT ${userId}, ${input.requesterName}, ${input.requesterEmail}, ${input.vehicleSummary},
          ${input.partNeeded}, ${input.destinationZip}, ${input.budgetRange},
          ${input.deliveryPreference}, ${referenceVin}, ${notes}, ${rateKey}
        WHERE (SELECT COUNT(*) FROM demand.part_pull_request
          WHERE rate_key = ${rateKey} AND received_at > clock_timestamp() - interval '1 hour') < 5
        RETURNING id`;

      const ids = yield* Schema.decodeUnknownEffect(IdRows)(rows);

      return ids[0]?.id ?? null;
    }),
  );

  if (id !== null) {
    const mail = yield* liveFormMailConfig;

    if (Option.isSome(mail)) {
      yield* sendNightmailEmail(
        {
          apiKey: mail.value.nightmailApiKey,
          baseUrl: mail.value.baseUrl,
          from: `Junkyard Index Parts Puller <${mail.value.fromEmail}>`,
          to: [mail.value.contactEmail],
          replyTo: [input.requesterEmail],
          subject: `Part Pull Request: ${sanitizeSubject(input.vehicleSummary)} (${input.destinationZip})`,
          text: [
            `Requester: ${input.requesterName} <${input.requesterEmail}>`,
            `Vehicle: ${input.vehicleSummary}`,
            `Part needed: ${input.partNeeded}`,
            `Destination ZIP: ${input.destinationZip}`,
            `Budget range: ${input.budgetRange}`,
            `Delivery: ${input.deliveryPreference}`,
            `Reference VIN: ${referenceVin ?? "(none)"}`,
            `Notes: ${notes ?? "(none)"}`,
            `Request ID: ${id}`,
          ].join("\n"),
          html: renderEmailLayout({
            preview: `Part pull request: ${input.vehicleSummary} (${input.destinationZip})`,
            heading: "New part pull request",
            blocks: [
              factsBlock([
                { label: "Requester", value: `${input.requesterName} (${input.requesterEmail})` },
                { label: "Vehicle", value: input.vehicleSummary },
                { label: "Part needed", value: input.partNeeded },
                { label: "Destination ZIP", value: input.destinationZip },
                { label: "Budget", value: input.budgetRange },
                { label: "Delivery", value: input.deliveryPreference },
                { label: "Reference VIN", value: referenceVin ?? "(none)" },
                { label: "Request ID", value: id },
              ]),
              ...(notes ? [neutralCalloutBlock(notes, { label: "Notes", preWrap: true })] : []),
            ],
            footer: [
              {
                segments: [textSegment("Reply directly to this email to follow up.")],
              },
            ],
          }),
        },
        transport,
      ).pipe(Effect.ignore);

      yield* emitOpsWebhook(
        {
          event: "form.part_pull_request",
          key: id,
          data: {
            requestId: id,
            vehicleSummary: sanitizeSubject(input.vehicleSummary).slice(0, 120),
            destinationZip: input.destinationZip,
            budgetRange: input.budgetRange,
          },
        },
        transport,
      );
    }
  }

  return id;
});

export const receivePullerApplication = Effect.fnUntraced(function* (
  input: typeof PullerApplication.Type,
  userId: string | null,
  rateKey: string,
  transport: typeof fetch = fetch,
) {
  const sql = yield* SqlClient.SqlClient;
  const specialties = optionalText(input.specialties);

  const id = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${rateKey}, 13))`;

      const rows = yield* sql`INSERT INTO demand.puller_application
        (user_id, name, email, home_zip, metro_area, frequent_yards, can_ship, specialties, rate_key)
        SELECT ${userId}, ${input.name}, ${input.email}, ${input.homeZip}, ${input.metroArea},
          ${input.frequentYards}, ${input.canShip}, ${specialties}, ${rateKey}
        WHERE (SELECT COUNT(*) FROM demand.puller_application
          WHERE rate_key = ${rateKey} AND received_at > clock_timestamp() - interval '1 hour') < 5
        RETURNING id`;

      const ids = yield* Schema.decodeUnknownEffect(IdRows)(rows);

      return ids[0]?.id ?? null;
    }),
  );

  if (id !== null) {
    const mail = yield* liveFormMailConfig;

    if (Option.isSome(mail)) {
      yield* sendNightmailEmail(
        {
          apiKey: mail.value.nightmailApiKey,
          baseUrl: mail.value.baseUrl,
          from: `Junkyard Index Parts Puller <${mail.value.fromEmail}>`,
          to: [mail.value.contactEmail],
          replyTo: [input.email],
          subject: `Local Puller Application: ${sanitizeSubject(input.metroArea)} (${input.homeZip})`,
          text: [
            `Name: ${input.name}`,
            `Email: ${input.email}`,
            `Home ZIP: ${input.homeZip}`,
            `Metro area: ${input.metroArea}`,
            `Frequent yards: ${input.frequentYards}`,
            `Can ship: ${input.canShip ? "Yes" : "No"}`,
            `Specialties: ${specialties ?? "(none)"}`,
            `Request ID: ${id}`,
          ].join("\n"),
          html: renderEmailLayout({
            preview: `Local puller application: ${input.metroArea} (${input.homeZip})`,
            heading: "New local puller application",
            blocks: [
              factsBlock([
                { label: "Name", value: input.name },
                { label: "Email", value: input.email },
                { label: "Home ZIP", value: input.homeZip },
                { label: "Metro area", value: input.metroArea },
                { label: "Frequent yards", value: input.frequentYards },
                { label: "Can ship", value: input.canShip ? "Yes" : "No" },
                { label: "Specialties", value: specialties ?? "(none)" },
                { label: "Request ID", value: id },
              ]),
            ],
            footer: [
              {
                segments: [textSegment("Reply directly to this email to follow up.")],
              },
            ],
          }),
        },
        transport,
      ).pipe(Effect.ignore);

      yield* emitOpsWebhook(
        {
          event: "form.puller_signup",
          key: id,
          data: {
            requestId: id,
            metroArea: sanitizeSubject(input.metroArea).slice(0, 120),
            homeZip: input.homeZip,
            canShip: input.canShip,
          },
        },
        transport,
      );
    }
  }

  return id;
});
