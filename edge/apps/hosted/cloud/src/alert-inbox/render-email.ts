import { createHmac } from "node:crypto";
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

function formatWholeUsd(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function nearbyBountyLine(
  hint: NearbyBountyEmailHint | null | undefined,
  origin: string,
): Segment | null {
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
    const anchor = link("View bounty", href);

    return {
      html: `<p style="margin:12px 0 8px;font-size:13px;color:#4b5563">${esc(prefix)}${anchor.html}</p>`,
      text: `${prefix}${anchor.text}`,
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
  const anchor = link("View bounties", href);

  return {
    html: `<p style="margin:12px 0 8px;font-size:13px;color:#4b5563">${esc(prefix)}${anchor.html}</p>`,
    text: `${prefix}${anchor.text}`,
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

const esc = (v: string) =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const cars = (n: number) => (n === 1 ? "vehicle" : "vehicles");
const searches = (n: number) => (n === 1 ? "saved search" : "saved searches");

type Segment = { html: string; text: string };

function words(text: string): Segment {
  return { html: esc(text), text };
}

function link(label: string, href: string): Segment {
  return {
    html:
      '<a style="color:#111827;text-decoration:underline" href="' +
      esc(href) +
      '">' +
      esc(label) +
      "</a>",
    text: label + " " + href,
  };
}

function paragraph(...parts: readonly Segment[]): Segment {
  return {
    html: '<p style="margin:4px 0">' + parts.map((p) => p.html).join("") + "</p>",
    text: parts.map((p) => p.text).join(""),
  };
}

function heading(text: string, level: 1 | 2): Segment {
  const tag = "h" + level;

  return { html: "<" + tag + ">" + esc(text) + "</" + tag + ">", text: text.toUpperCase() };
}

function vehicleLines(
  v: RenderVehicle,
  hidden: readonly IngestionSource[],
  hiddenYards: readonly HiddenYardRef[] = [],
): Segment[] {
  const name = v.year + " " + v.make + " " + v.model;
  const dest = destination(v, hidden, hiddenYards);

  const out = v.imageUrl
    ? [
        {
          html:
            '<img src="' + esc(v.imageUrl) + '" width="90" height="68" alt="' + esc(name) + '"/>',
          text: "",
        },
      ]
    : [paragraph(words("No image"))];

  out.push(paragraph(words(name)));

  if (v.color) out.push(paragraph(words(v.color)));
  out.push(
    paragraph(words(v.locationName)),
    paragraph(words(v.locationCity + ", " + v.stateAbbr)),
    paragraph(words("Available: " + arrivalLabel(v.arrivalDate))),
  );

  if (v.yardConfirmedAt !== undefined)
    out.push(paragraph(words(YardFreshness.formatLastChecked(v.yardConfirmedAt))));

  if (v.row) out.push(paragraph(words("Row " + v.row + (v.space ? ", Space " + v.space : ""))));

  const stock = v.stockNumber.trim();

  if (stock) out.push(paragraph(words("Stock: " + stock)));

  if (dest.kind !== "inventory") {
    out.push(paragraph(words(dest.explanation)));
    const id = vehicleIdentifier(v);

    if (id) out.push(paragraph(words(id.label === "VIN" ? "VIN: " + id.value : id.value)));
  } else if (dest.explanation) {
    out.push(paragraph(words(dest.explanation)));
  }

  if (dest.kind !== "unavailable") out.push(paragraph(link(dest.label, dest.href)));

  return out;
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

  const body = [
    heading("Daily Saved Search Update", 1),
    paragraph(words("We found " + summary + ".")),
  ];

  for (const alert of previews) {
    const vehicles = alert.match.previewVehicles.slice(0, limit);
    const n = alert.match.count;
    const remaining = n - vehicles.length;

    body.push(
      heading(alert.searchName, 2),
      paragraph(words(n + " new " + cars(n) + (alert.query ? ' for "' + alert.query + '"' : ""))),
    );

    for (const vehicle of vehicles) body.push(...vehicleLines(vehicle, hidden, hiddenYards));

    if (remaining > 0)
      body.push(paragraph(words("...and " + remaining + " more " + cars(remaining))));
    body.push(
      paragraph(link("View Results", alert.searchUrl)),
      paragraph(link("Unsubscribe from this alert", unsubscribe(alert.searchId, "page", context))),
    );
  }

  const omitted = alerts.length - previews.length;

  if (omitted) {
    const n = count - previews.reduce((sum, alert) => sum + alert.match.count, 0);
    body.push(
      paragraph(
        words(
          "...and " +
            omitted +
            " more " +
            searches(omitted) +
            " with " +
            n +
            " new " +
            cars(n) +
            ". ",
        ),
        link("View all saved searches", manage),
        words("."),
      ),
    );
  }

  const nearbyLine = nearbyBountyLine(context.nearbyBounties, context.origin);

  if (nearbyLine) body.push(nearbyLine);

  body.push(
    { html: "<hr/>", text: "-".repeat(40) },
    paragraph(
      words(
        "You're receiving this email because you have email alerts enabled for one or more saved searches. ",
      ),
      link("Manage your saved searches", manage),
      words("."),
    ),
  );

  return {
    subject: "Daily saved search update: " + count + " new " + cars(count),
    html:
      '<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="background:#f3f4f6;font-family:Arial,sans-serif"><div data-skip-in-text="true" style="display:none">' +
      esc(summary) +
      '</div><main style="max-width:600px;background:white;margin:auto;padding:40px 20px">' +
      body.map((item) => item.html).join("") +
      "</main></body></html>",
    text: body.flatMap((item) => (item.text ? [item.text] : [])).join("\n\n"),
    headers: {
      "List-Unsubscribe":
        "<" +
        unsubscribe(first.searchId, alerts.length === 1 ? "search" : "account", context) +
        ">",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}
