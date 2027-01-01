import { storedMatches } from "./request-matches.ts";
import type { SnapshotReader } from "../yard-snapshots/stored-object.ts";
import {
  linkSegment,
  paragraphBlock,
  primaryButtonBlock,
  renderEmailLayout,
  textSegment,
  type InlineSegment,
} from "@junkyard-index/email";
import {
  formatUsd,
  type BountyBoardState,
  type BountyCommand,
  type PayoutStatus,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Cause, Clock, Config, Effect, Option, Predicate, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sessionIdentity } from "../account/session.ts";
import { liveFormMailConfig } from "../forms/inbox.ts";
import { sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";
import { reportFailure, type Operation as SentryOperation } from "../telemetry/sentry.ts";
import {
  abandonCheckout,
  claimPayoutRelease,
  claimPullerStripeOnboarding,
  finalizePullerStripeAccount,
  keepCheckoutPending,
  listOwedRefunds,
  listStaleCheckouts,
  markEscrowFunded,
  markEscrowRefundedByBounty,
  markEscrowRefundedByPaymentIntent,
  prepareEscrowCheckout,
  readBountyByPayment,
  readPendingCheckout,
  readPullerStripeAccount,
  readRefundCandidate,
  recordPayoutReleased,
  releasePayoutClaim,
  releasePullerStripeOnboardingClaim,
  reopenReturnedRefund,
  updatePullerPayoutStatusByAccount,
} from "./escrow-store.ts";
import {
  BountyStripeError,
  bountyStripeConnectSettings,
  createEscrowCheckoutSession,
  createExpressAccount,
  createOnboardingLink,
  expireCheckoutSession,
  fetchExpressAccountStatus,
  findEscrowCheckout,
  findExpressAccountByUserId,
  findPullerTransfer,
  isConnectPlatformNotReadyError,
  PayoutAccountNotReady,
  PayoutBlocked,
  readPaymentRefund,
  refundEscrowPayment,
  refusedOutright,
  releasePullerTransfer,
  verifyBountyConnectWebhook,
  type BountyStripeConnect,
} from "./stripe-connect.ts";
import { notifyMatchingPullersForNewBounty, notifyPullersOfChange } from "./puller-alerts.ts";
import { recordDispute, reportProblem } from "./problems.ts";
import { publicName } from "./public-name.ts";
import {
  type BountyListFilter,
  BountyProblem,
  canUploadProofPhoto,
  listBountyBoard,
  mutateBounty,
  type PublicBountyOg,
  readPublicBountyOgById,
} from "./store.ts";
import { changeTerms } from "./terms.ts";

export type BountyReadResult =
  | { readonly ok: true; readonly state: BountyBoardState }
  | { readonly ok: false; readonly status: 503; readonly message: string };

export type PublicBountyOgReadResult =
  | { readonly ok: true; readonly bounty: PublicBountyOg | null }
  | { readonly ok: false; readonly status: 503 };

/** What happened to the buyer's payment: `pending` means it is still held and will be retried. */
type BountyRefund = "none" | "refunded" | "pending";

export type BountyMutateResult =
  | {
      readonly ok: true;
      readonly id: string;
      readonly status: string;
      readonly refund: BountyRefund;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 409 | 503;
      readonly message: string;
    };

export const CONNECT_ONBOARDING_UNAVAILABLE_MESSAGE =
  "Stripe bank payouts are being finalized on our side. Your puller profile is saved, and payouts will open as soon as Stripe finishes platform verification.";

export type BountyUrlResult =
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 409 | 503;
      readonly message: string;
    };

export type BountyConnectOnboardingResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: true; readonly unavailable: true; readonly message: string }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 409 | 503;
      readonly message: string;
    };

export type BountyConnectStatusResult =
  | { readonly ok: true; readonly payoutStatus: PayoutStatus }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 409 | 503;
      readonly message: string;
    };

export type BountyPayoutReleaseResult =
  | { readonly ok: true; readonly transferId: string }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 409 | 503;
      readonly message: string;
    };

const RecipientRow = Schema.Struct({
  email: Schema.NonEmptyString,
  discord_id: Schema.NullOr(Schema.NonEmptyString),
});

const DmChannel = Schema.Struct({ id: Schema.NonEmptyString });

const isBountyUrlBoundaryBefore = (char: string | undefined) =>
  char === undefined || /\s/u.test(char);

const isBountyUrlBoundaryAfter = (char: string | undefined) =>
  char === undefined || /[\s.,)]/u.test(char);

function findExactBountyUrlIndex(text: string, bountyUrl: string): number {
  let from = text.length;

  while (from >= 0) {
    const index = text.lastIndexOf(bountyUrl, from);

    if (index === -1) return -1;

    const beforeChar = index > 0 ? text[index - 1] : undefined;
    const afterChar = text[index + bountyUrl.length];

    if (isBountyUrlBoundaryBefore(beforeChar) && isBountyUrlBoundaryAfter(afterChar)) {
      return index;
    }

    from = index - 1;
  }

  return -1;
}

function bountyParagraphSegments(text: string, bountyUrl: string): readonly InlineSegment[] {
  const index = findExactBountyUrlIndex(text, bountyUrl);

  if (index === -1) return [textSegment(text)];

  const before = text.slice(0, index);
  const after = text.slice(index + bountyUrl.length);
  const segments: InlineSegment[] = [];

  if (before) segments.push(textSegment(before));

  segments.push(linkSegment("Junkyard Index Bounties", bountyUrl));

  if (after) segments.push(textSegment(after));

  return segments;
}

export function renderBountyNotificationHtml(
  subject: string,
  text: string,
  bountyId: string,
): string {
  const bountyUrl = `https://junkyardindex.com/bounties?bounty=${encodeURIComponent(bountyId)}`;

  return renderEmailLayout({
    preview: text,
    heading: subject,
    blocks: [
      paragraphBlock(bountyParagraphSegments(text, bountyUrl)),
      primaryButtonBlock("View bounty", bountyUrl),
    ],
    footer: [
      {
        segments: [
          textSegment(
            "You're receiving this email because of your activity on Junkyard Index Bounties.",
          ),
        ],
      },
    ],
  });
}

const sendCounterpartyNotification = Effect.fnUntraced(function* (
  userId: string,
  subject: string,
  text: string,
  bountyId: string,
) {
  const mail = yield* liveFormMailConfig;

  if (Option.isNone(mail)) return;

  const sql = yield* SqlClient.SqlClient;

  const [recipient] = yield* Schema.decodeUnknownEffect(Schema.Array(RecipientRow))(
    yield* sql`SELECT email, discord_id FROM auth."user" WHERE id = ${userId}`,
  ).pipe(Effect.orElseSucceed(() => []));

  if (!recipient) return;

  yield* sendNightmailEmail({
    apiKey: mail.value.nightmailApiKey,
    baseUrl: mail.value.baseUrl,
    from: `Junkyard Index Bounties <${mail.value.fromEmail}>`,
    to: [recipient.email],
    subject,
    text,
    html: renderBountyNotificationHtml(subject, text, bountyId),
  }).pipe(Effect.ignore);

  const botToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN"));

  if (recipient.discord_id && Option.isSome(botToken) && Redacted.value(botToken.value).trim()) {
    const token = Redacted.value(botToken.value).trim();

    yield* Effect.tryPromise({
      try: async (signal) => {
        const dmRes = await fetch("https://discord.com/api/v10/users/@me/channels", {
          method: "POST",
          headers: {
            authorization: "Bot " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ recipient_id: recipient.discord_id }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        });

        if (!dmRes.ok) return;
        const channel = Schema.decodeUnknownOption(DmChannel)(await dmRes.json());

        if (Option.isNone(channel)) return;

        await fetch(`https://discord.com/api/v10/channels/${channel.value.id}/messages`, {
          method: "POST",
          headers: {
            authorization: "Bot " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ content: `**${subject}**\n${text}` }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        });
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);
  }
});

const NameRow = Schema.Struct({
  name: Schema.NullOr(Schema.String),
});

const readAccountName = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(NameRow))(
    yield* sql`SELECT name FROM auth."user" WHERE id = ${userId}`,
  ).pipe(Effect.orElseSucceed(() => []));

  return row?.name ?? null;
});

interface TaggedFailure {
  readonly _tag: string;
  readonly message?: string;
}

const sqlFailureReason = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("SqlError"),
    reason: Schema.Struct({
      _tag: Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,40}$/u)),
    }),
  }),
);

const sqlFailureCode = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("SqlError"),
    reason: Schema.Struct({
      cause: Schema.Struct({
        code: Schema.String.check(Schema.isPattern(/^[A-Z0-9_]{5,40}$/u)),
      }),
    }),
  }),
);

function sanitizeLogDetail(raw: string): string {
  return raw
    .replace(
      /\b(?:[sr]k_(?:(?:test|live)|org_(?:test|live))|rkcs_test|whsec)_[A-Za-z0-9_*]+/gu,
      "[redacted-stripe-secret]",
    )
    .replace(/\b(?:Bearer|Bot)\s+[A-Za-z0-9._~+/-]+=*/giu, "[redacted-token]")
    .replace(/\b(?:cookie|set-cookie)\s*:\s*[^\r\n]+/giu, "[redacted-cookie]")
    .replace(
      /\b(?:cookie|set-cookie|better-auth\.[a-z0-9_.-]+)\s*=\s*[^\s;,]+/giu,
      "[redacted-cookie]",
    )
    .replace(/[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/giu, "[redacted-email]")
    .slice(0, 300);
}

function safeFailureFields(operation: SentryOperation, error: TaggedFailure) {
  if (error instanceof BountyStripeError) {
    return {
      operation,
      tag: error._tag,
      stripeOperation: error.operation,
      ...(error.status !== undefined ? { stripeStatus: error.status } : undefined),
      ...(error.type ? { stripeType: error.type } : undefined),
      ...(error.code ? { stripeCode: error.code } : undefined),
      ...(error.detail ? { detail: sanitizeLogDetail(error.detail) } : undefined),
    };
  }

  const sqlReason = sqlFailureReason(error);
  const sqlCode = sqlFailureCode(error);

  if (Option.isSome(sqlReason)) {
    return {
      operation,
      tag: error._tag,
      sqlReason: sqlReason.value.reason._tag,
      ...(Option.isSome(sqlCode) ? { sqlCode: sqlCode.value.reason.cause.code } : undefined),
      detail: Option.isSome(sqlCode)
        ? `${sqlReason.value.reason._tag} (${sqlCode.value.reason.cause.code})`
        : sqlReason.value.reason._tag,
    };
  }

  const rawMessage = error.message;

  if (
    Predicate.isTagged(error, "BountyProblem") ||
    Predicate.isTagged(error, "TimeoutError") ||
    Predicate.isTagged(error, "TransferUnconfirmed") ||
    Predicate.isTagged(error, "RefundReturned") ||
    Predicate.isTagged(error, "SessionUnavailable")
  ) {
    return {
      operation,
      tag: error._tag,
      ...(rawMessage ? { detail: sanitizeLogDetail(rawMessage) } : undefined),
    };
  }

  return {
    operation,
    tag: error._tag,
  };
}

const logAndReportConnectFailure = (operation: SentryOperation, error: TaggedFailure) =>
  Effect.logError(
    "Bounty Stripe Connect operation failed",
    safeFailureFields(operation, error),
  ).pipe(Effect.andThen(reportFailure(operation)(Cause.fail(error))));

const handleBountyProblem = (operation: SentryOperation, problem: BountyProblem) =>
  (problem.status >= 500 ? logAndReportConnectFailure(operation, problem) : Effect.void).pipe(
    Effect.as({
      ok: false as const,
      status: problem.status,
      message: problem.message,
    }),
  );

const resolveConnectConfig = bountyStripeConnectSettings.pipe(
  Effect.tapError((error) =>
    Effect.logError("Stripe Connect configuration failed", {
      tag: error._tag,
      ...(error instanceof BountyStripeError ? { stripeOperation: error.operation } : undefined),
    }),
  ),
  Effect.orElseSucceed(() => null),
);

const resolveConnectConfigFor = (operation: SentryOperation) =>
  bountyStripeConnectSettings.pipe(
    Effect.tapError((error) => logAndReportConnectFailure(operation, error)),
    Effect.orElseSucceed(() => null),
  );

const reportConnectPlatformUnready = (error: BountyStripeError) =>
  Effect.gen(function* () {
    const utcDay = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10);

    yield* logAndReportConnectFailure("account.startPullerConnectOnboarding", error);

    yield* emitOpsWebhook({
      event: "bounty.connect_unready",
      key: `connect_unready:onboard:${utcDay}`,
      data: {
        source: "onboarding",
        reasons: [sanitizeLogDetail(error.detail ?? error.operation)],
      },
    }).pipe(Effect.ignore);

    return {
      ok: true as const,
      unavailable: true as const,
      message: CONNECT_ONBOARDING_UNAVAILABLE_MESSAGE,
    };
  });

const payoutBlockedMessage: Readonly<Record<PayoutBlocked["reason"], string>> = {
  disputed:
    "The payment for this bounty is in a dispute, so the payout is on hold and no money was sent. Contact support@junkyardindex.com to settle it.",
  refunded:
    "Refunds to the buyer left less of this payment than the payout, so no money was sent. Contact support@junkyardindex.com to settle it.",
};

const payoutAccountMessage: Readonly<Record<PayoutAccountNotReady["payoutStatus"], string>> = {
  pending:
    "Payouts are not set up with Stripe yet, so no money was sent. The payment is still held. Continue Stripe setup in the puller profile, then release the payout.",
  restricted:
    "Stripe is not accepting payouts to this account right now, so no money was sent. The payment is still held. Continue Stripe setup in the puller profile to see what Stripe needs, then release the payout again.",
};

/** Asks Stripe each time: it can switch an account off long after the setup was finished. */
const requirePayoutAccount = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  accountId: string,
) {
  const payoutStatus = yield* fetchExpressAccountStatus(connect, accountId);

  yield* updatePullerPayoutStatusByAccount(accountId, payoutStatus);

  if (payoutStatus !== "enabled")
    return yield* new PayoutAccountNotReady({
      payoutStatus: payoutStatus === "restricted" ? "restricted" : "pending",
    });
});

const alertPayoutBlocked = (bountyId: string, reason: PayoutBlocked["reason"] | "stripe_key") =>
  emitOpsWebhook({
    event: "bounty.event",
    key: `payout_blocked:${bountyId}`,
    data: { action: `payout_blocked_${reason}`, bountyId, status: "ready_for_payout" },
  }).pipe(Effect.ignore);

export const executePayoutTransfer = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  bountyId: string,
  requesterUserId: string | null,
) {
  const claimToken = crypto.randomUUID();
  const candidate = yield* claimPayoutRelease(bountyId, requesterUserId, claimToken);

  if (candidate.kind === "not_eligible") {
    return {
      ok: false as const,
      status: candidate.status,
      message: candidate.message,
    };
  }

  if (candidate.kind === "already_released") {
    return { ok: true as const, transferId: candidate.transferId };
  }

  if (candidate.kind === "in_progress") {
    return {
      ok: false as const,
      status: 409 as const,
      message:
        "Payout release is already in progress for this bounty. If it is still not paid in a few minutes, try again.",
    };
  }

  if (candidate.kind === "puller_not_onboarded") {
    return {
      ok: false as const,
      status: 409 as const,
      message: payoutAccountMessage.pending,
    };
  }

  const giveClaimBack = releasePayoutClaim(candidate.bountyId, claimToken).pipe(Effect.ignore);

  // The claim is given back only when nothing was sent. While it is kept, nothing can refund or resend
  // the payout before the next release has looked for it.
  const transfer = yield* findPullerTransfer(connect, candidate).pipe(
    // With no answer, a transfer sent by the release whose claim was taken over may still exist.
    Effect.tapError(() => (candidate.tookOverClaim ? Effect.void : giveClaimBack)),
    Effect.flatMap((sent) =>
      sent === null
        ? requirePayoutAccount(connect, candidate.destinationAccountId).pipe(
            Effect.andThen(releasePullerTransfer(connect, candidate)),
            // TransferUnconfirmed is the one failure after which the transfer may exist.
            Effect.tapErrorTag(
              ["BountyStripeError", "TimeoutError", "PayoutBlocked", "PayoutAccountNotReady"],
              () => giveClaimBack,
            ),
          )
        : Effect.succeed(sent),
    ),
    Effect.tapError((error) =>
      Effect.logError("Bounty payout was not released", {
        bountyId,
        ...safeFailureFields("account.releaseBountyPayout", error),
      }),
    ),
    // A revoked key, or a restricted one without the permission, fails every payout until it changes.
    Effect.tapErrorTag("BountyStripeError", ({ status }) =>
      status === 401 || status === 403 ? alertPayoutBlocked(bountyId, "stripe_key") : Effect.void,
    ),
    Effect.catchTag(["PayoutBlocked", "PayoutAccountNotReady"], (blocked) =>
      Effect.succeed(blocked),
    ),
  );

  if (transfer instanceof PayoutAccountNotReady)
    return {
      ok: false as const,
      status: 409 as const,
      message: payoutAccountMessage[transfer.payoutStatus],
    };

  if (transfer instanceof PayoutBlocked) {
    yield* alertPayoutBlocked(bountyId, transfer.reason);

    return {
      ok: false as const,
      status: 409 as const,
      message: payoutBlockedMessage[transfer.reason],
    };
  }

  const transferId = transfer;

  yield* recordPayoutReleased(candidate.bountyId, transferId, claimToken).pipe(
    Effect.retry({ times: 2 }),
    Effect.tapError((error) =>
      Effect.logError("Bounty payout was sent but not recorded; the next release records it", {
        bountyId,
        transferId,
        error: String(error),
      }),
    ),
  );

  yield* emitOpsWebhook({
    event: "bounty.event",
    key: `payout_released:${candidate.bountyId}`,
    data: {
      action: "payout_released",
      bountyId: candidate.bountyId,
      status: "payout_released",
    },
  }).pipe(Effect.ignore);

  yield* sendCounterpartyNotification(
    candidate.pullerUserId,
    `Payout released: ${formatUsd(candidate.amountCents)} for ${candidate.partName}`,
    `Junkyard Index transferred ${formatUsd(candidate.amountCents)} to your connected Stripe Express account for ${candidate.partName}.`,
    candidate.bountyId,
  );

  return { ok: true as const, transferId };
});

const returnedRefundNotice =
  "A bounty refund came back to our Stripe balance and will not be resent; a person must pay the buyer another way";

const returnedManualRefundNotice =
  "A refund a person made for a bounty came back to our Stripe balance; check in Stripe what the buyer is owed";

const settleRefund = Effect.fnUntraced(
  function* (
    connect: BountyStripeConnect,
    refund: { readonly bountyId: string; readonly paymentIntentId: string },
  ) {
    yield* refundEscrowPayment(connect, refund);
    yield* markEscrowRefundedByBounty(refund.bountyId);
  },
  (effect, _connect, refund) =>
    effect.pipe(
      Effect.tapCause((cause) =>
        Effect.logError(
          Option.exists(Cause.findErrorOption(cause), Predicate.isTagged("RefundReturned"))
            ? returnedRefundNotice
            : "Bounty refund is still owed; it will be retried",
          { ...refund, cause: sanitizeLogDetail(Cause.pretty(cause)) },
        ),
      ),
    ),
);

const refundCancelledBounty = Effect.fnUntraced(function* (bountyId: string) {
  const refund = yield* readRefundCandidate(bountyId);

  if (!refund) return "none" as const;

  const connect = yield* resolveConnectConfig;

  if (!connect) {
    yield* Effect.logError("Bounty refund is owed but Stripe Connect is off", refund);

    return "pending" as const;
  }

  return yield* settleRefund(connect, refund).pipe(
    Effect.as("refunded" as const),
    Effect.orElseSucceed(() => "pending" as const),
  );
});

/** Retries every refund a cancelled bounty still owes. Safe to run at any time, in any number. */
export const retryOwedBountyRefunds = Effect.gen(function* () {
  const owed = yield* listOwedRefunds;

  const outcomes = yield* Effect.forEach(owed, ({ bountyId }) => refundCancelledBounty(bountyId));

  return {
    owed: owed.length,
    refunded: outcomes.filter((outcome) => outcome === "refunded").length,
  };
});

const recordEscrowPayment = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  payment: { readonly bountyId: string; readonly paymentIntentId: string },
) {
  const { bountyId, paymentIntentId } = payment;
  const funded = yield* markEscrowFunded(bountyId, paymentIntentId);

  if (funded?.cancelledNeedsRefund) {
    yield* settleRefund(connect, { bountyId, paymentIntentId });
  } else if (funded?.newlyFunded) {
    yield* emitOpsWebhook({
      event: "bounty.event",
      key: `escrow_funded:${bountyId}`,
      data: {
        action: "escrow_funded",
        bountyId,
        status: "funded_held",
      },
    }).pipe(Effect.ignore);

    if (funded.claimedByUserId) {
      yield* sendCounterpartyNotification(
        funded.claimedByUserId,
        `Payment held (${formatUsd(funded.pullerPayoutCents)} net): ${funded.partName}`,
        `The buyer paid for ${funded.make} ${funded.model} (${funded.partName}), and we hold the payment until they confirm delivery. You are cleared to pull the part. Upload your proof photo and see how to get the part to the buyer at https://junkyardindex.com/bounties?bounty=${bountyId}`,
        bountyId,
      );
    }
  }
});

/** Moves a pending checkout on only as far as Stripe confirms: paid, over, or still waiting. */
const settleCheckout = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  pending: { readonly bountyId: string; readonly attempt: string; readonly since: number },
) {
  const checkout = yield* findEscrowCheckout(connect, pending);

  if (checkout.kind === "paid") {
    yield* recordEscrowPayment(connect, {
      bountyId: pending.bountyId,
      paymentIntentId: checkout.paymentIntentId,
    });

    return "paid" as const;
  }

  if (checkout.kind !== "none") return "waiting" as const;

  yield* abandonCheckout(pending.bountyId, pending.attempt);

  return "abandoned" as const;
});

/** Settles checkouts whose session was never created, or whose Stripe event never arrived. */
export const settleStaleCheckouts = Effect.gen(function* () {
  const connect = yield* resolveConnectConfig;

  if (!connect) return { stale: 0, paid: 0, abandoned: 0, waiting: 0, failed: 0 };

  const stale = yield* listStaleCheckouts;

  const outcomes = yield* Effect.forEach(stale, (pending) =>
    settleCheckout(connect, pending).pipe(
      Effect.tapCause((cause) =>
        Effect.logError("Bounty checkout could not be settled; it will be retried", {
          bountyId: pending.bountyId,
          cause: sanitizeLogDetail(Cause.pretty(cause)),
        }),
      ),
      Effect.orElseSucceed(() => "failed" as const),
    ),
  );

  const count = (wanted: (typeof outcomes)[number]) =>
    outcomes.filter((outcome) => outcome === wanted).length;

  return {
    stale: stale.length,
    paid: count("paid"),
    abandoned: count("abandoned"),
    waiting: count("waiting"),
    failed: count("failed"),
  };
});

export const readBountyBoard = Effect.fnUntraced(function* (
  cookie: string,
  filter: BountyListFilter,
  secret: Redacted.Redacted<string>,
  snapshots: SnapshotReader,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    const viewer = identity
      ? {
          id: identity.id,
          // Blank when unknown: it only fills in the puller profile form.
          displayName: publicName(yield* readAccountName(identity.id), ""),
        }
      : null;

    const connect = yield* resolveConnectConfig;

    const state = yield* listBountyBoard(
      filter,
      viewer,
      connect !== null,
      yield* storedMatches(snapshots),
    );

    return { ok: true as const, state };
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        ok: false as const,
        status: 503 as const,
        message: "Bounty board is temporarily unavailable.",
      }),
    ),
  );
});

export const executeBountyCommand = Effect.fnUntraced(function* (
  identity: { readonly id: string; readonly email: string },
  command: BountyCommand,
  resolveZip?: Parameters<typeof mutateBounty>[3],
) {
  return yield* Effect.gen(function* () {
    if (command.action === "report_problem")
      return {
        ok: true as const,
        ...(yield* reportProblem(identity.id, command)),
        refund: "none" as const,
      };

    if (command.action === "change_terms") {
      const before = yield* changeTerms(identity.id, command);

      // Only another delivery can open the request to more pullers.
      if (before !== command.deliveryPreference)
        yield* notifyPullersOfChange(command.bountyId, before);

      return {
        ok: true as const,
        id: command.bountyId,
        status: "open" as const,
        refund: "none" as const,
      };
    }

    const name = publicName(
      yield* readAccountName(identity.id),
      command.action === "create_bounty" ? "Buyer" : "Puller",
    );

    const outcome = yield* mutateBounty(identity.id, name, command, resolveZip);

    if (command.action === "confirm_delivery") {
      const connect = yield* resolveConnectConfig;

      if (connect) {
        yield* executePayoutTransfer(connect, outcome.id, null).pipe(Effect.ignore);
      }
    }

    const refund =
      command.action === "cancel_bounty"
        ? yield* refundCancelledBounty(outcome.id).pipe(Effect.option)
        : Option.some("none" as const);

    yield* emitOpsWebhook({
      event: "bounty.event",
      key: `${outcome.action}:${outcome.id}`,
      data: {
        action: outcome.action,
        bountyId: outcome.id,
        status: outcome.status,
      },
    }).pipe(Effect.ignore);

    if (command.action === "create_bounty") {
      yield* notifyMatchingPullersForNewBounty(outcome.id).pipe(
        Effect.catch((error) =>
          Effect.logError("Puller alert fan-out failed for new bounty", {
            bountyId: outcome.id,
            error: String(error),
          }),
        ),
      );
    }

    if (outcome.notifyUserId && outcome.notifySubject && outcome.notifyText) {
      yield* sendCounterpartyNotification(
        outcome.notifyUserId,
        outcome.notifySubject,
        outcome.notifyText,
        outcome.id,
      );
    }

    if (Option.isNone(refund))
      return {
        ok: false as const,
        status: 503 as const,
        message:
          "The bounty is cancelled, but we could not check its payment. Any refund owed will be sent automatically.",
      };

    return {
      ok: true as const,
      id: outcome.id,
      status: outcome.status,
      refund: refund.value,
    };
  }).pipe(
    Effect.catchTag("BountyProblem", (problem: BountyProblem) =>
      Effect.succeed({
        ok: false as const,
        status: problem.status,
        message: problem.message,
      }),
    ),
    Effect.catch(() =>
      Effect.succeed({
        ok: false as const,
        status: 503 as const,
        message: "Could not complete bounty action right now.",
      }),
    ),
  );
});

export const writeBountyBoard = Effect.fnUntraced(function* (
  cookie: string,
  command: BountyCommand,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity)
      return {
        ok: false as const,
        status: 401 as const,
        message: "Sign in to post bounties or submit puller offers.",
      };

    return yield* executeBountyCommand(identity, command);
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        ok: false as const,
        status: 503 as const,
        message: "Could not complete bounty action right now.",
      }),
    ),
  );
});

export const authorizeBountyProofUpload = Effect.fnUntraced(function* (
  cookie: string,
  bountyId: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity) return false;

    return yield* canUploadProofPhoto(identity.id, bountyId);
  }).pipe(Effect.orElseSucceed(() => false));
});

export const startPullerConnectOnboarding = Effect.fnUntraced(function* (
  cookie: string,
  origin: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity)
      return {
        ok: false as const,
        status: 401 as const,
        message: "Sign in to connect Stripe Express payouts.",
      };

    const connect = yield* resolveConnectConfigFor("account.startPullerConnectOnboarding");

    if (!connect)
      return {
        ok: false as const,
        status: 503 as const,
        message: "Stripe Connect Express payouts are not enabled on this environment yet.",
      };

    const claimToken = crypto.randomUUID();
    const claim = yield* claimPullerStripeOnboarding(identity.id, claimToken);

    if (claim.kind === "no_profile")
      return {
        ok: false as const,
        status: 400 as const,
        message: "Save your Local Puller Profile first before connecting Stripe Express payouts.",
      };

    if (claim.kind === "in_progress")
      return {
        ok: false as const,
        status: 409 as const,
        message: "Stripe payout setup is already starting. Wait a few seconds and try again.",
      };

    let accountId: string;

    if (claim.kind === "existing") {
      accountId = claim.accountId;
    } else {
      const MAX_ACCOUNT_CREATE_KEYS = 5;

      const createAccountWithFallback = (
        attempt: number,
      ): Effect.Effect<
        { readonly accountId: string; readonly payoutStatus: PayoutStatus },
        BountyStripeError | Cause.TimeoutError
      > => {
        const idempotencyKey =
          attempt === 1
            ? `jyi-bounty-acct:${identity.id}`
            : `jyi-bounty-acct:${identity.id}:v${attempt}`;

        return createExpressAccount(connect, {
          userId: identity.id,
          email: identity.email,
          idempotencyKey,
        }).pipe(
          Effect.catchIf(
            (error): error is BountyStripeError =>
              error instanceof BountyStripeError &&
              attempt < MAX_ACCOUNT_CREATE_KEYS &&
              ((error.idempotentReplayed && refusedOutright(error.status)) ||
                (error.type === "idempotency_error" && error.status === 400)),
            () =>
              Effect.gen(function* () {
                const discovered = yield* findExpressAccountByUserId(connect, identity.id);

                if (discovered) return discovered;

                return yield* createAccountWithFallback(attempt + 1);
              }),
          ),
        );
      };

      accountId = yield* Effect.gen(function* () {
        const existing = yield* findExpressAccountByUserId(connect, identity.id);

        if (existing) {
          return yield* finalizePullerStripeAccount(
            identity.id,
            claimToken,
            existing.accountId,
            existing.payoutStatus,
          );
        }

        const created = yield* createAccountWithFallback(1);

        return yield* finalizePullerStripeAccount(
          identity.id,
          claimToken,
          created.accountId,
          created.payoutStatus,
        );
      }).pipe(
        Effect.ensuring(
          releasePullerStripeOnboardingClaim(identity.id, claimToken).pipe(Effect.ignore),
        ),
      );
    }

    const url = yield* createOnboardingLink(connect, { accountId, origin });

    return { ok: true as const, url };
  }).pipe(
    Effect.catchIf(
      (error): error is BountyStripeError =>
        error instanceof BountyStripeError && isConnectPlatformNotReadyError(error),
      (error) => reportConnectPlatformUnready(error),
    ),
    Effect.catchTag("BountyProblem", (problem: BountyProblem) =>
      handleBountyProblem("account.startPullerConnectOnboarding", problem),
    ),
    Effect.catch((error) =>
      logAndReportConnectFailure("account.startPullerConnectOnboarding", error).pipe(
        Effect.as({
          ok: false as const,
          status: 503 as const,
          message: "Could not start Stripe Connect Express onboarding right now.",
        }),
      ),
    ),
  );
});

export const syncPullerConnectStatus = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity)
      return {
        ok: false as const,
        status: 401 as const,
        message: "Sign in to check Stripe Connect payout status.",
      };

    const connect = yield* resolveConnectConfigFor("account.syncPullerConnectStatus");

    if (!connect)
      return {
        ok: false as const,
        status: 503 as const,
        message: "Stripe Connect Express payouts are not enabled on this environment yet.",
      };

    const profile = yield* readPullerStripeAccount(identity.id);

    if (!profile.stripeAccountId)
      return { ok: true as const, payoutStatus: "not_started" as const };

    const payoutStatus = yield* fetchExpressAccountStatus(connect, profile.stripeAccountId);
    yield* updatePullerPayoutStatusByAccount(profile.stripeAccountId, payoutStatus);

    return { ok: true as const, payoutStatus };
  }).pipe(
    Effect.catchTag("BountyProblem", (problem: BountyProblem) =>
      handleBountyProblem("account.syncPullerConnectStatus", problem),
    ),
    Effect.catch((error) =>
      logAndReportConnectFailure("account.syncPullerConnectStatus", error).pipe(
        Effect.as({
          ok: false as const,
          status: 503 as const,
          message: "Could not refresh Stripe Connect status right now.",
        }),
      ),
    ),
  );
});

/**
 * Returns the one payment page a buyer can use for this bounty. An earlier session that can still be paid
 * is reused, and one that was paid is recorded, so no attempt can charge the buyer twice.
 */
export const openEscrowCheckout = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  buyer: { readonly id: string; readonly email: string },
  bountyId: string,
  origin: string,
) {
  const checkout = yield* prepareEscrowCheckout(buyer.id, bountyId);
  let current = yield* findEscrowCheckout(connect, checkout);

  if (current.kind === "none") {
    // Without an outright refusal the session may exist, and only Stripe's list can tell.
    const unconfirmed = (error: { readonly message: string }) =>
      Effect.logWarning("Bounty checkout may not have been created", {
        bountyId,
        error: sanitizeLogDetail(error.message),
      });

    yield* createEscrowCheckoutSession(connect, {
      ...checkout,
      buyerEmail: buyer.email,
      origin,
    }).pipe(
      Effect.asVoid,
      Effect.catchTags({
        BountyStripeError: (error) =>
          refusedOutright(error.status)
            ? abandonCheckout(bountyId, checkout.attempt).pipe(Effect.andThen(Effect.fail(error)))
            : unconfirmed(error),
        TimeoutError: unconfirmed,
      }),
    );

    current = yield* findEscrowCheckout(connect, checkout);
  }

  if (current.kind === "paid") {
    yield* recordEscrowPayment(connect, { bountyId, paymentIntentId: current.paymentIntentId });

    return yield* new BountyProblem({
      status: 409,
      message: "You already paid for this bounty. Refresh the page to see it.",
    });
  }

  if (current.kind === "processing")
    return yield* new BountyProblem({
      status: 409,
      message: "Your payment for this bounty is still processing. You do not need to pay again.",
    });

  if (current.kind === "none")
    return yield* new BountyProblem({
      status: 503,
      message: "Stripe could not open the payment page. You have not been charged. Try again.",
    });

  if (!(yield* keepCheckoutPending(bountyId))) {
    yield* expireCheckoutSession(connect, current.sessionId);

    return yield* new BountyProblem({
      status: 409,
      message: "This bounty changed while the payment page was opening. Refresh and try again.",
    });
  }

  return { ok: true as const, url: current.url };
});

export const startBountyEscrowCheckout = Effect.fnUntraced(function* (
  cookie: string,
  bountyId: string,
  origin: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity)
      return {
        ok: false as const,
        status: 401 as const,
        message: "Sign in to pay for this bounty.",
      };

    const connect = yield* resolveConnectConfigFor("account.startBountyEscrowCheckout");

    if (!connect)
      return {
        ok: false as const,
        status: 503 as const,
        message: "Bounty payments are not enabled on this environment yet.",
      };

    return yield* openEscrowCheckout(connect, identity, bountyId, origin);
  }).pipe(
    Effect.catchTag("BountyProblem", (problem: BountyProblem) =>
      handleBountyProblem("account.startBountyEscrowCheckout", problem),
    ),
    Effect.catch((error) =>
      logAndReportConnectFailure("account.startBountyEscrowCheckout", error).pipe(
        Effect.as({
          ok: false as const,
          status: 503 as const,
          message: "Could not open the payment page right now.",
        }),
      ),
    ),
  );
});

export const releaseBountyPayout = Effect.fnUntraced(function* (
  cookie: string,
  bountyId: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity)
      return {
        ok: false as const,
        status: 401 as const,
        message: "Sign in to release bounty payout.",
      };

    const connect = yield* resolveConnectConfigFor("account.releaseBountyPayout");

    if (!connect)
      return {
        ok: false as const,
        status: 503 as const,
        message: "Stripe Connect payouts are not enabled on this environment yet.",
      };

    return yield* executePayoutTransfer(connect, bountyId, identity.id);
  }).pipe(
    Effect.catch((error) =>
      logAndReportConnectFailure("account.releaseBountyPayout", error).pipe(
        Effect.as({
          ok: false as const,
          status: 503 as const,
          message: "Could not release bounty payout right now.",
        }),
      ),
    ),
  );
});

/** Reopens and reports a bounty whose refund came back. Returns whether we hold its payment again. */
const reportReturnedRefund = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  paymentIntentId: string,
  taggedBountyId: string | null,
) {
  // Deleting an account deletes its bounties, but the buyer is still owed, so the tag we put on the
  // refund counts too. Anything else in the Stripe account is not ours to report.
  const bounty = yield* readBountyByPayment(paymentIntentId);
  const bountyId = bounty?.bountyId ?? taggedBountyId;

  if (bountyId === null) return false;

  const refund = yield* readPaymentRefund(connect, paymentIntentId);

  if (refund.kind !== "returned") return false;

  yield* reopenReturnedRefund(bountyId);

  yield* Effect.logError(refund.ours ? returnedRefundNotice : returnedManualRefundNotice, {
    bountyId,
    bountyStatus: bounty?.status ?? "deleted",
    paymentIntentId,
    refundId: refund.refundId,
    reason: refund.reason,
    owedCents: refund.owedCents,
  });

  yield* emitOpsWebhook({
    event: "bounty.event",
    key: `refund_returned:${refund.refundId}`,
    data: { action: "refund_returned", bountyId, status: bounty?.status ?? "deleted" },
  }).pipe(Effect.ignore);

  return bounty !== null && bounty.status !== "completed";
});

export const receiveBountyStripeWebhook = Effect.fnUntraced(function* (
  body: ArrayBuffer,
  signature: string,
) {
  return yield* Effect.gen(function* () {
    const connect = yield* resolveConnectConfigFor("account.bountyStripeWebhook");

    if (!connect) return 503;

    const verified = yield* verifyBountyConnectWebhook(
      connect,
      new Uint8Array(body),
      signature,
    ).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Bounty Stripe webhook rejected", {
          operation: "account.bountyStripeWebhook",
          reason: error.operation,
        }),
      ),
      Effect.option,
    );

    if (Option.isNone(verified)) return 400;

    const event = verified.value;

    if (event.kind === "checkout_funded") {
      // A failure here answers 500, so Stripe delivers the event again.
      yield* recordEscrowPayment(connect, event);
    } else if (event.kind === "checkout_expired") {
      const pending = yield* readPendingCheckout(event.bountyId);

      if (pending) yield* settleCheckout(connect, pending);
    } else if (event.kind === "account_updated") {
      yield* updatePullerPayoutStatusByAccount(event.accountId, event.payoutStatus);
    } else if (event.kind === "charge_partly_refunded") {
      yield* Effect.logWarning("Partial refund in Stripe; bounty escrow left unchanged", {
        paymentIntentId: event.paymentIntentId,
      });
    } else if (event.kind === "dispute") {
      yield* recordDispute(event);
    } else if (event.kind === "refund_failed") {
      yield* reportReturnedRefund(connect, event.paymentIntentId, event.bountyId);
    } else if (event.kind === "charge_refunded") {
      // This event can arrive after the refund it announces has already come back.
      if (yield* reportReturnedRefund(connect, event.paymentIntentId, null)) return 200;

      const settled = yield* markEscrowRefundedByPaymentIntent(event.paymentIntentId);

      if (!settled) {
        yield* Effect.logWarning(
          "Refund arrived during a bounty payout; Stripe will send it again",
          {
            paymentIntentId: event.paymentIntentId,
          },
        );

        return 500;
      }
    }

    return 200;
  }).pipe(
    Effect.catch((error) =>
      Effect.logError(
        "Bounty Stripe webhook failed; Stripe will send it again",
        safeFailureFields("account.bountyStripeWebhook", error),
      ).pipe(
        Effect.andThen(reportFailure("account.bountyStripeWebhook")(Cause.fail(error))),
        Effect.as(500),
      ),
    ),
  );
});

export const readPublicBountyOg = (bountyId: string) =>
  readPublicBountyOgById(bountyId).pipe(
    Effect.map((bounty): PublicBountyOgReadResult => ({ ok: true, bounty })),
    Effect.catch((error) =>
      Effect.logError(
        "Could not read public bounty OG metadata",
        safeFailureFields("account.readPublicBountyOg", error),
      ).pipe(
        Effect.andThen(reportFailure("account.readPublicBountyOg")(Cause.fail(error))),
        Effect.as({ ok: false, status: 503 } satisfies PublicBountyOgReadResult),
      ),
    ),
  );
