import {
  factsBlock,
  neutralCalloutBlock,
  paragraphBlock,
  primaryButtonBlock,
  renderEmailLayout,
  textSegment,
  warningCalloutBlock,
  type EmailFragment,
} from "@junkyard-index/email";
import {
  BountyStatus,
  EscrowStatus,
  formatUsd,
  isHandoffOpen,
  type BountyCommand,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Effect, Option, Predicate, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { liveFormMailConfig } from "../forms/inbox.ts";
import { sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { sendOpsWebhook } from "../telemetry/ops-webhook.ts";
import { BountyProblem } from "./store.ts";

type ReportCommand = Extract<BountyCommand, { readonly action: "report_problem" }>;

/** Enough to add something forgotten, and too few to flood the inbox. */
const MAX_OPEN_REPORTS = 5;

/** A bank's question about a payment, before or instead of a dispute. */
const INQUIRY = "payment_inquiry";

const ProblemRow = Schema.Struct({
  id: Schema.String,
  bounty_id: Schema.String,
  source: Schema.Literals(["buyer", "puller", "dispute"]),
  reason: Schema.String,
  details: Schema.NullOr(Schema.String),
  reporter_email: Schema.NullOr(Schema.String),
  status: BountyStatus,
  escrow_status: EscrowStatus,
  part_name: Schema.String,
  paid_cents: Schema.Int,
});

const whereTheMoneyIs: Readonly<Record<EscrowStatus, string>> = {
  unfunded: "not paid yet",
  checkout_pending: "not paid yet",
  funded_held: "paid by the buyer, not paid out",
  ready_for_payout: "paid by the buyer, not paid out",
  payout_released: "paid by the buyer and paid out to the puller",
  refunded: "refunded to the buyer",
};

/** What a dispute or a bank's question means for us. Only a dispute takes the money back. */
function disputeAdvice({ reason, escrow_status }: typeof ProblemRow.Type): string {
  const what =
    reason === INQUIRY
      ? "The buyer's bank is asking about this payment. No money has been taken. Answer it in Stripe."
      : "The buyer's bank took this payment back until it decides. Answer the dispute in Stripe.";

  if (escrow_status === "payout_released")
    return `${what} The puller was already paid, so money the bank keeps comes from us.`;

  if (escrow_status === "refunded")
    return `${what} The buyer was already refunded, so say that in the answer.`;

  return `${what} Nothing is paid out until we win it or it closes, and the delivery details are closed.`;
}

/**
 * Emails us, and alerts Back Office the first time only. The address and phone number of a deal are
 * never added. Returns whether the email went out; the hourly job sends it again when it did not.
 */
const notifyProblem = Effect.fnUntraced(function* (
  problem: typeof ProblemRow.Type,
  attempt: "first" | "again",
) {
  const sql = yield* SqlClient.SqlClient;
  const mail = yield* liveFormMailConfig;

  // One dispute can be told twice: as the bank's question, and again when the bank takes the money.
  const once = problem.source === "dispute" ? `${problem.id}:${problem.reason}` : problem.id;

  if (attempt === "first")
    yield* sendOpsWebhook({
      event: "bounty.event",
      key: `problem:${once}`,
      data: {
        action: `problem_${problem.reason}`,
        bountyId: problem.bounty_id,
        status: problem.status,
      },
    });

  if (Option.isNone(mail)) return false;

  const reasonLabel = problem.reason.replaceAll("_", " ");

  const fromLabel =
    problem.source === "dispute" ? "Stripe (the buyer's bank)" : `the ${problem.source}`;

  const statusLabel = `${problem.status}, ${formatUsd(problem.paid_cents)} ${whereTheMoneyIs[problem.escrow_status]}`;
  const bountyUrl = `https://junkyardindex.com/bounties?bounty=${problem.bounty_id}`;

  const lines = [
    `Bounty: ${bountyUrl}`,
    `Part: ${problem.part_name}`,
    `From: ${fromLabel}`,
    `Reason: ${reasonLabel}`,
    `Status: ${statusLabel}`,
    ...(problem.details === null ? [] : ["", problem.details]),
    "",
    problem.source === "dispute"
      ? disputeAdvice(problem)
      : "Reply to this email to answer them. The other person has not been told.",
  ];

  const text = lines.join("\n");

  const blocks: EmailFragment[] = [
    factsBlock([
      { label: "Part", value: problem.part_name },
      { label: "From", value: fromLabel },
      { label: "Reason", value: reasonLabel },
      { label: "Status", value: statusLabel },
    ]),
  ];

  if (problem.details !== null) {
    blocks.push(neutralCalloutBlock(problem.details, { label: "Details", preWrap: true }));
  }

  if (problem.source === "dispute") {
    blocks.push(warningCalloutBlock(disputeAdvice(problem)));
  } else {
    blocks.push(
      paragraphBlock([
        textSegment("Reply to this email to answer them. The other person has not been told."),
      ]),
    );
  }

  blocks.push(primaryButtonBlock("Open bounty", bountyUrl, "left"));

  const html = renderEmailLayout({
    preview: `${problem.part_name} (${reasonLabel})`,
    heading: problem.source === "dispute" ? "Stripe payment dispute" : "Bounty problem reported",
    blocks,
    footer: [
      {
        segments: [textSegment("Internal owner alert from Junkyard Index Bounties.")],
      },
    ],
  });

  return yield* sendNightmailEmail({
    apiKey: mail.value.nightmailApiKey,
    baseUrl: mail.value.baseUrl,
    from: `Junkyard Index Bounties <${mail.value.fromEmail}>`,
    to: [mail.value.contactEmail],
    replyTo: problem.reporter_email === null ? undefined : [problem.reporter_email],
    subject: `Bounty problem: ${reasonLabel} (${problem.part_name.replace(/\s+/gu, " ").slice(0, 80)})`,
    text,
    html,
    idempotencyKey: `bounty-problem:${once}`,
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.andThen(
      sql`UPDATE bounties.problem SET notified_at = now()
        WHERE id = ${problem.id}::uuid AND reason = ${problem.reason}`,
    ),
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logError("Bounty problem email was not sent; the hourly job sends it again", {
        problemId: problem.id,
        bountyId: problem.bounty_id,
        tag: error._tag,
      }).pipe(Effect.as(false)),
    ),
  );
});

const readUnsent = Effect.fnUntraced(function* (id: string | null) {
  const sql = yield* SqlClient.SqlClient;

  const wanted =
    id === null ? sql`p.created_at < now() - interval '2 minutes'` : sql`p.id = ${id}::uuid`;

  return yield* Schema.decodeUnknownEffect(Schema.Array(ProblemRow))(
    yield* sql`SELECT p.id::text AS id, p.bounty_id::text AS bounty_id, p.source, p.reason, p.details,
        u.email AS reporter_email, b.status, b.escrow_status, b.part_name,
        b.bounty_cents + b.shipping_cents AS paid_cents
      FROM bounties.problem p
      JOIN bounties.bounty b ON b.id = p.bounty_id
      LEFT JOIN auth."user" u ON u.id = p.reporter_user_id
      WHERE p.notified_at IS NULL AND ${wanted}
      ORDER BY p.created_at
      LIMIT 25`,
  );
});

/** Tells us about a stored problem now. It is already safe, so failing here loses nothing. */
const notifyNow = (id: string, attempt: "first" | "again") =>
  readUnsent(id).pipe(
    Effect.flatMap((problems) =>
      Effect.forEach(problems, (problem) => notifyProblem(problem, attempt)),
    ),
    Effect.catch(() => Effect.logError("Bounty problem could not be sent yet", { problemId: id })),
  );

export const resendProblems = Effect.gen(function* () {
  if (Option.isNone(yield* liveFormMailConfig)) return { unsent: 0, sent: 0 };

  const problems = yield* readUnsent(null);
  const sent = yield* Effect.forEach(problems, (problem) => notifyProblem(problem, "again"));

  return { unsent: problems.length, sent: sent.filter(Boolean).length };
});

const DealRow = Schema.Struct({
  buyer_user_id: Schema.String,
  claimed_by_user_id: Schema.NullOr(Schema.String),
  status: BountyStatus,
  escrow_status: EscrowStatus,
});

const EarlierRow = Schema.Struct({ repeated: Schema.Boolean, open_reports: Schema.Int });

const notSaved = () =>
  new BountyProblem({
    status: 503,
    message:
      "We cannot tell if this was saved. Send it again (it only counts once), or email support@junkyardindex.com.",
  });

/** Stores what is wrong, then tells us. The other person is not told. */
export const reportProblem = Effect.fnUntraced(function* (userId: string, command: ReportCommand) {
  const sql = yield* SqlClient.SqlClient;

  const { status, repeated } = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        // Only a query that starts after the lock sees what an earlier holder of it saved.
        const [deal] = yield* Schema.decodeUnknownEffect(Schema.Array(DealRow))(
          yield* sql`SELECT buyer_user_id, claimed_by_user_id, status, escrow_status
            FROM bounties.bounty
            WHERE id = ${command.bountyId}::uuid
            FOR UPDATE`,
        );

        const source =
          deal?.buyer_user_id === userId
            ? "buyer"
            : deal?.claimed_by_user_id === userId
              ? "puller"
              : null;

        if (!deal || source === null)
          return yield* new BountyProblem({ status: 404, message: "Bounty not found." });

        const [earlier] = yield* Schema.decodeUnknownEffect(Schema.Tuple([EarlierRow]))(
          yield* sql`SELECT coalesce(bool_or(id = ${command.requestId}::uuid), false) AS repeated,
              count(*) FILTER (WHERE resolved_at IS NULL)::int AS open_reports
            FROM bounties.problem
            WHERE bounty_id = ${command.bountyId}::uuid AND reporter_user_id = ${userId}`,
        );

        if (earlier.repeated) return { status: deal.status, repeated: true };

        if (!isHandoffOpen(deal.status, deal.escrow_status))
          return yield* new BountyProblem({
            status: 409,
            message:
              "We are not holding a payment for this bounty now. Email support@junkyardindex.com and we will look at it.",
          });

        if (earlier.open_reports >= MAX_OPEN_REPORTS)
          return yield* new BountyProblem({
            status: 409,
            message:
              "We already have your reports about this bounty. A person will reply by email.",
          });

        yield* sql`INSERT INTO bounties.problem (id, bounty_id, source, reporter_user_id, reason, details)
          VALUES (${command.requestId}::uuid, ${command.bountyId}::uuid, ${source}, ${userId},
            ${command.reason}, ${command.details || null})`;

        return { status: deal.status, repeated: false };
      }),
    )
    .pipe(
      Effect.catchTag(["SqlError", "SchemaError"], (error) =>
        // Only the type: the message could quote what they wrote.
        Effect.logError("Bounty problem report was not saved", {
          bountyId: command.bountyId,
          requestId: command.requestId,
          tag: error._tag,
          ...(Predicate.isTagged(error, "SqlError") ? { reason: error.reason._tag } : undefined),
        }).pipe(Effect.andThen(Effect.fail(notSaved()))),
      ),
    );

  yield* notifyNow(command.requestId, repeated ? "again" : "first");

  return { id: command.bountyId, status };
});

/**
 * Records that a buyer's bank disputes a payment, or only asks about it. Stripe may send the same one
 * more than once, and in any order. We are told again only when a question became a dispute.
 */
export const recordDispute = Effect.fnUntraced(function* (dispute: {
  readonly disputeId: string;
  readonly paymentIntentId: string;
  readonly inquiry: boolean;
  readonly answerBy: number | null;
}) {
  const sql = yield* SqlClient.SqlClient;

  const deadline =
    dispute.answerBy === null
      ? null
      : `Stripe takes our answer until ${new Date(dispute.answerBy * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC.`;

  const [stored] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ id: Schema.String })),
  )(
    yield* sql`INSERT INTO bounties.problem AS known
        (bounty_id, source, reason, stripe_dispute_id, details)
      SELECT id, 'dispute', ${dispute.inquiry ? INQUIRY : "payment_disputed"}, ${dispute.disputeId},
        ${deadline}
      FROM bounties.bounty WHERE stripe_payment_intent_id = ${dispute.paymentIntentId}
      ON CONFLICT (stripe_dispute_id) DO UPDATE
        SET reason = excluded.reason, details = excluded.details, notified_at = NULL, resolved_at = NULL
        WHERE known.reason = ${INQUIRY} AND excluded.reason <> ${INQUIRY}
      RETURNING id::text AS id`,
  );

  // Nothing is stored for a payment that is not a bounty, or a dispute we already know.
  if (stored) yield* notifyNow(stored.id, "first");
});

const StalledRow = Schema.Struct({
  bounty_id: Schema.String,
  status: BountyStatus,
  kind: Schema.Literals(["paid", "pulled", "shipped"]),
});

/**
 * Tells Back Office once about each step of a deal that stopped moving. Nothing is sent to the buyer or
 * the puller, and no money moves. A claimed bounty with a held payment last changed when it was paid.
 */
export const alertStalledDeals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const stalled = yield* Schema.decodeUnknownEffect(Schema.Array(StalledRow))(
    yield* sql`SELECT deal.bounty_id, deal.status, deal.kind FROM (
        SELECT id::text AS bounty_id, status,
          CASE status WHEN 'claimed' THEN 'paid' ELSE status END AS kind,
          CASE status
            WHEN 'claimed' THEN updated_at < now() - interval '7 days'
            WHEN 'pulled' THEN pulled_at < now() - interval '10 days'
            ELSE shipped_at < now() - interval '10 days'
          END AS late
        FROM bounties.bounty
        WHERE escrow_status = 'funded_held' AND status IN ('claimed', 'pulled', 'shipped')
      ) deal
      WHERE deal.late AND NOT EXISTS (SELECT 1 FROM bounties.stall_alert sent
        WHERE sent.bounty_id::text = deal.bounty_id AND sent.kind = deal.kind)
      LIMIT 25`,
  );

  const sent = yield* Effect.forEach(stalled, (deal) =>
    sendOpsWebhook({
      event: "bounty.event",
      key: `stalled_${deal.kind}:${deal.bounty_id}`,
      data: { action: `stalled_${deal.kind}`, bountyId: deal.bounty_id, status: deal.status },
    }).pipe(
      // Remembered only once it arrived, so the next hour tries again.
      Effect.tap((arrived) =>
        arrived
          ? sql`INSERT INTO bounties.stall_alert (bounty_id, kind)
              VALUES (${deal.bounty_id}::uuid, ${deal.kind}) ON CONFLICT DO NOTHING`.pipe(
              Effect.asVoid,
            )
          : Effect.void,
      ),
    ),
  );

  return { stalled: stalled.length, sent: sent.filter(Boolean).length };
});
