import { formatUsd, type BountyShippingYard } from "@junkyard-index/hosted-cloud-web/bounties";

/**
 * Draft buyer confirmation email for part requests.
 *
 * Intentionally NOT wired into `service.ts`, `route.ts`, or any cron yet:
 * new customer emails require owner approval before being switched on.
 */

export interface BuyerRequestEmailContext {
  readonly bountyId: string;
  readonly buyerName: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly shippingCents: number;
  readonly shippingYards: readonly BountyShippingYard[];
}

export interface DraftBuyerEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function vehicleLabel(ctx: BuyerRequestEmailContext): string {
  const years = ctx.yearMin === ctx.yearMax ? String(ctx.yearMin) : `${ctx.yearMin}-${ctx.yearMax}`;

  return `${years} ${ctx.make} ${ctx.model}`;
}

function formatYardLines(yards: readonly BountyShippingYard[]): readonly string[] {
  return yards.slice(0, 3).map((yard) => {
    const place = [yard.city, yard.stateAbbr].filter(Boolean).join(", ");
    const dist = yard.distanceMiles !== null ? `, ${yard.distanceMiles} mi` : "";
    const cars = `${yard.vehicleCount} car${yard.vehicleCount === 1 ? "" : "s"}`;
    const contact = [yard.partsHref, yard.phone].filter(Boolean).join(" | ");

    return `- ${yard.yardName} (${place}${dist}, ${cars}): ${contact}`;
  });
}

function toSimpleHtml(lines: readonly string[]): string {
  return lines.flatMap((line) => (line.length > 0 ? [`<p>${escapeHtml(line)}</p>`] : [])).join("");
}

/** Confirmation email sent right after a buyer posts a part request. */
export function formatBuyerConfirmationEmail(ctx: BuyerRequestEmailContext): DraftBuyerEmail {
  const vehicle = vehicleLabel(ctx);
  const requestUrl = `https://junkyardindex.com/bounties?bounty=${ctx.bountyId}`;

  const offerSummary =
    ctx.shippingCents > 0
      ? `${formatUsd(ctx.bountyCents)} + ${formatUsd(ctx.shippingCents)} shipping`
      : formatUsd(ctx.bountyCents);

  const yardLines = formatYardLines(ctx.shippingYards);
  const subject = `Your part request is posted: ${vehicle} ${ctx.partName}`;

  const lines = [
    `Hi ${ctx.buyerName},`,
    "",
    `We posted your request for a ${ctx.partName} (${vehicle}) at ${offerSummary}.`,
    "You are not charged unless you accept an offer from a puller.",
    "",
    "We don't have many pullers yet, so you may not get an offer.",
    ...(yardLines.length > 0
      ? [
          "These yards have matching cars and ship parts, so they may be able to help now (call or check their site to confirm the part is still on the car):",
          ...yardLines,
        ]
      : [
          `You can also check live yard listings directly: https://junkyardindex.com/search?q=${encodeURIComponent(`${ctx.make} ${ctx.model}`)}&minYear=${ctx.yearMin}&maxYear=${ctx.yearMax}`,
        ]),
    "",
    `View or cancel your request anytime: ${requestUrl}`,
  ];

  return {
    subject,
    text: lines.join("\n"),
    html: toSimpleHtml(lines),
  };
}
