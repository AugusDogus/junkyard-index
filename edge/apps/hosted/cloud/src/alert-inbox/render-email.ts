import { createHmac } from "node:crypto";
import {
  linkSegment,
  mutedBlock,
  paragraphBlock,
  primaryButtonBlock,
  renderEmailLayout,
  searchHeaderBlock,
  strongSegment,
  textSegment,
  vehicleCardBlock,
  type EmailFragment,
  type InlineSegment,
} from "@junkyard-index/email";
import { arrivalLabel } from "@junkyard-index/inventory/search-card";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { YardFreshness, type HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import {
  destination,
  vehicleIdentifier,
  type RenderAlert,
  type RenderVehicle,
} from "./render-alert.ts";

interface NearbyBountyEmailHint {
  readonly count: number;
  readonly maxBountyCents: number;
  readonly maxPullerPayoutCents?: number;
  readonly topBounty: {
    readonly id: string;
    readonly yearMin: number;
    readonly yearMax: number;
    readonly make: string;
    readonly model: string;
    readonly bountyCents: number;
    readonly pullerPayoutCents?: number;
  } | null;
  readonly zip: string | null;
  readonly radiusMiles: number;
}

export interface EmailDeliveryContext {
  readonly origin: string;
  readonly unsubscribeKey: string;
  readonly accountId: string;
  readonly nearbyBounties?: NearbyBountyEmailHint | null;
}

interface NearbyBountyRendered {
  readonly segments: readonly InlineSegment[];
  readonly text: string;
}

function formatWholeUsd(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function nearbyBountyLine(
  hint: NearbyBountyEmailHint | null | undefined,
  origin: string,
): NearbyBountyRendered | null {
  if (!hint || hint.count < 1) return null;

  const query = new URLSearchParams();

  if (hint.count === 1 && hint.topBounty) {
    query.set("bounty", hint.topBounty.id);

    if (hint.zip) {
      query.set("zip", hint.zip);
      query.set("radius", String(hint.radiusMiles));
    }

    const yearLabel =
      hint.topBounty.yearMin === hint.topBounty.yearMax
        ? String(hint.topBounty.yearMin)
        : `${hint.topBounty.yearMin}-${hint.topBounty.yearMax}`;

    const vehicleLabel = `${yearLabel} ${hint.topBounty.make} ${hint.topBounty.model}`;
    const href = `${origin}/bounties?${query.toString()}`;
    const payoutCents = hint.topBounty.pullerPayoutCents ?? hint.topBounty.bountyCents;
    const prefix = `Headed to the yard? ${formatWholeUsd(payoutCents)} puller payout near you (${vehicleLabel}) · `;

    return {
      segments: [textSegment(prefix), linkSegment("View bounty", href)],
      text: `${prefix}View bounty ${href}`,
    };
  }

  if (hint.zip) {
    query.set("zip", hint.zip);
    query.set("radius", String(hint.radiusMiles));
  }

  const qs = query.toString();
  const href = `${origin}/bounties${qs ? `?${qs}` : ""}`;
  const maxPayoutCents = hint.maxPullerPayoutCents ?? hint.maxBountyCents;
  const prefix = `Headed to the yard? ${hint.count} open pulls near you (up to ${formatWholeUsd(maxPayoutCents)} puller payout) · `;

  return {
    segments: [textSegment(prefix), linkSegment("View bounties", href)],
    text: `${prefix}View bounties ${href}`,
  };
}

const defaultEmailContext: EmailDeliveryContext = {
  origin: "https://test-inbox.invalid",
  unsubscribeKey: "junkyard-test-inbox-fixture",
  accountId: "test-inbox-recipient",
};

function unsubscribe(
  searchId: string,
  target: "page" | "search" | "account",
  context: EmailDeliveryContext,
) {
  const id = target === "account" ? context.accountId : searchId;

  const key =
    target === "account"
      ? createHmac("sha256", context.unsubscribeKey)
          .update("junkyard-index:user-unsubscribe:key")
          .digest()
      : context.unsubscribeKey;

  const token = createHmac("sha256", key).update(id).digest("hex");

  const path = {
    account: "/api/unsubscribe-all",
    search: "/api/unsubscribe",
    page: "/unsubscribe",
  }[target];

  return context.origin + path + "?id=" + encodeURIComponent(id) + "&token=" + token;
}

const cars = (n: number) => (n === 1 ? "vehicle" : "vehicles");
const searches = (n: number) => (n === 1 ? "saved search" : "saved searches");

function vehicleTitle(v: RenderVehicle): string {
  const trim = v.trim?.trim() ?? "";
  const base = `${v.year} ${v.make} ${v.model}`;

  return trim ? `${base} ${trim}` : base;
}

function vehicleBlockAndText(
  v: RenderVehicle,
  hidden: readonly IngestionSource[],
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const baseName = `${v.year} ${v.make} ${v.model}`;
  const displayName = vehicleTitle(v);
  const dest = destination(v, hidden, hiddenYards);
  const arrivalText = "Available: " + arrivalLabel(v.arrivalDate);
  const rowText = v.row ? "Row " + v.row + (v.space ? ", Space " + v.space : "") : undefined;
  const stock = v.stockNumber.trim();
  const stockText = stock ? "Stock: " + stock : undefined;

  const lastCheckedText =
    v.yardConfirmedAt !== undefined
      ? YardFreshness.formatLastChecked(v.yardConfirmedAt)
      : undefined;

  const locationLine = [v.locationCity, v.stateAbbr].filter(Boolean).join(", ");
  const textLines: string[] = [];

  if (!v.imageUrl) textLines.push("No image");

  textLines.push(baseName);

  if (v.color) textLines.push(v.color);

  if (v.locationName.trim()) textLines.push(v.locationName);

  if (locationLine) textLines.push(locationLine);

  textLines.push(arrivalText);

  if (lastCheckedText) textLines.push(lastCheckedText);

  if (rowText) textLines.push(rowText);

  if (stockText) textLines.push(stockText);

  let identifier: { readonly label?: string; readonly value: string } | undefined;
  let explanation: string | undefined;

  if (dest.kind !== "inventory") {
    explanation = dest.explanation;
    textLines.push(dest.explanation);
    const id = vehicleIdentifier(v);

    if (id) {
      identifier = id.label === "VIN" ? { label: "VIN:", value: id.value } : { value: id.value };
      textLines.push(id.label === "VIN" ? "VIN: " + id.value : id.value);
    }
  } else if (dest.explanation) {
    explanation = dest.explanation;
    textLines.push(dest.explanation);
  }

  let actionLink: { readonly label: string; readonly href: string } | undefined;

  if (dest.kind !== "unavailable") {
    actionLink = { label: dest.label, href: dest.href };
    textLines.push(dest.label + " " + dest.href);
  }

  return {
    block: vehicleCardBlock({
      name: displayName,
      imageUrl: v.imageUrl,
      color: v.color || undefined,
      yardName: v.locationName,
      locationLine,
      rowLine: rowText,
      arrivalLine: arrivalText,
      stockLine: stockText,
      lastCheckedLine: lastCheckedText,
      explanation,
      identifier,
      actionLink,
    }),
    textLines,
  };
}

export function emailMessage(
  alerts: readonly RenderAlert[],
  hidden: readonly IngestionSource[],
  context: EmailDeliveryContext = defaultEmailContext,
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const manage = context.origin + "/settings/searches";
  const first = alerts[0];

  if (!first) throw Error("An email digest requires an eligible saved search.");

  const previews = alerts.slice(0, 10);
  const limit = Math.max(1, Math.floor(10 / previews.length));
  const count = alerts.reduce((sum, alert) => sum + alert.match.count, 0);

  const summary =
    count + " new " + cars(count) + " across " + alerts.length + " " + searches(alerts.length);

  const blocks: EmailFragment[] = [
    paragraphBlock([
      textSegment("We found "),
      strongSegment(String(count)),
      textSegment(" new " + cars(count) + " across "),
      strongSegment(String(alerts.length)),
      textSegment(" " + searches(alerts.length) + "."),
    ]),
  ];

  const textParts: string[] = ["DAILY SAVED SEARCH UPDATE", "We found " + summary + "."];

  for (const alert of previews) {
    const vehicles = alert.match.previewVehicles.slice(0, limit);
    const n = alert.match.count;
    const remaining = n - vehicles.length;
    const subtitle = n + " new " + cars(n) + (alert.query ? ' for "' + alert.query + '"' : "");
    const alertUnsubscribeUrl = unsubscribe(alert.searchId, "page", context);

    blocks.push(searchHeaderBlock(alert.searchName, subtitle));
    textParts.push(alert.searchName.toUpperCase(), subtitle);

    for (const vehicle of vehicles) {
      const rendered = vehicleBlockAndText(vehicle, hidden, hiddenYards);
      blocks.push(rendered.block);
      textParts.push(...rendered.textLines);
    }

    if (remaining > 0) {
      const moreText = "...and " + remaining + " more " + cars(remaining);
      blocks.push(mutedBlock([textSegment(moreText)], { align: "center", italic: true }));
      textParts.push(moreText);
    }

    blocks.push(
      primaryButtonBlock("View results", alert.searchUrl, "center"),
      mutedBlock(
        [linkSegment("Unsubscribe from this alert", alertUnsubscribeUrl, { subtle: true })],
        { align: "center" },
      ),
    );

    textParts.push(
      "View Results " + alert.searchUrl,
      "Unsubscribe from this alert " + alertUnsubscribeUrl,
    );
  }

  const omitted = alerts.length - previews.length;

  if (omitted) {
    const n = count - previews.reduce((sum, alert) => sum + alert.match.count, 0);

    const omittedPrefix =
      "...and " + omitted + " more " + searches(omitted) + " with " + n + " new " + cars(n) + ". ";

    blocks.push(
      mutedBlock(
        [
          textSegment(omittedPrefix),
          linkSegment("View all saved searches", manage),
          textSegment("."),
        ],
        { align: "center" },
      ),
    );
    textParts.push(omittedPrefix + "View all saved searches " + manage + ".");
  }

  const nearbyLine = nearbyBountyLine(context.nearbyBounties, context.origin);

  if (nearbyLine) {
    blocks.push(mutedBlock(nearbyLine.segments, { align: "left" }));
    textParts.push(nearbyLine.text);
  }

  textParts.push(
    "-".repeat(40),
    "You're receiving this email because you have email alerts enabled for one or more saved searches. Manage your saved searches " +
      manage +
      ".",
  );

  return {
    subject: "Daily saved search update: " + count + " new " + cars(count),
    html: renderEmailLayout({
      preview: summary,
      heading: "Daily Saved Search Update",
      blocks,
      footer: [
        {
          segments: [
            textSegment(
              "You're receiving this email because you have email alerts enabled for one or more saved searches. ",
            ),
            linkSegment("Manage your saved searches", manage),
            textSegment("."),
          ],
        },
      ],
    }),
    text: textParts.filter((line) => line.trim().length > 0).join("\n\n"),
    headers: {
      "List-Unsubscribe":
        "<" +
        unsubscribe(first.searchId, alerts.length === 1 ? "search" : "account", context) +
        ">",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}
