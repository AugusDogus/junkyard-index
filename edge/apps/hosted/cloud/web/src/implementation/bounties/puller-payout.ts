import { formatUsd } from "@junkyard-index/hosted-cloud-web/bounties";

export function formatPullerPayout(
  bountyCents: number,
  platformFeeCents: number,
  shippingCents: number,
): string {
  const pullerPartCents = Math.max(0, bountyCents - platformFeeCents);

  if (shippingCents > 0) {
    return `Puller gets ${formatUsd(pullerPartCents)} + ${formatUsd(shippingCents)} shipping`;
  }

  return `Puller gets ${formatUsd(pullerPartCents)}`;
}
