import { createHash } from "node:crypto";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { YardFreshness, type HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import {
  destination,
  vehicleIdentifier,
  type RenderAlert,
  type RenderVehicle,
} from "./render-alert.ts";

function vehicleEmbed(
  vehicle: RenderVehicle,
  hidden: readonly IngestionSource[],
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const dest = destination(vehicle, hidden, hiddenYards);

  const fields = [
    { name: "Location", value: vehicle.locationName, inline: true },
    { name: "Area", value: vehicle.locationCity + ", " + vehicle.stateAbbr, inline: true },
  ];

  if (vehicle.row)
    fields.push({
      name: "Row",
      value: vehicle.row + (vehicle.space ? ", Space " + vehicle.space : ""),
      inline: true,
    });

  if (vehicle.color) fields.push({ name: "Color", value: vehicle.color, inline: true });

  const stock = vehicle.stockNumber.trim();

  if (stock) fields.push({ name: "Stock", value: stock, inline: true });

  if (vehicle.yardConfirmedAt !== undefined)
    fields.push({
      name: "Freshness",
      value: YardFreshness.formatLastChecked(vehicle.yardConfirmedAt),
      inline: true,
    });

  if (dest.kind !== "inventory") {
    const id = vehicleIdentifier(vehicle);

    if (id) fields.push({ name: id.label, value: id.value, inline: false });
  }

  const target =
    dest.kind === "unavailable"
      ? ""
      : new URL(dest.href).href.replace(
          /[()[\]<>]/gu,
          (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
        );

  return {
    title: vehicle.year + " " + vehicle.make + " " + vehicle.model,
    url: dest.kind === "inventory" ? dest.href : undefined,
    description:
      dest.kind === "unavailable"
        ? dest.explanation
        : "[" +
          dest.label +
          "](" +
          target +
          ")" +
          (dest.explanation ? "\n" + dest.explanation : ""),
    color: 0x5865f2,
    fields,
    thumbnail: vehicle.imageUrl ? { url: vehicle.imageUrl } : undefined,
  };
}

export function discordMessage(
  alert: RenderAlert,
  hidden: readonly IngestionSource[],
  groupId: string,
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const vehicles = alert.match.previewVehicles.slice(0, 9);
  const count = alert.match.count;
  const remaining = count - vehicles.length;

  const header = {
    title: "New Vehicles Found: " + alert.searchName,
    description:
      "Found **" +
      count +
      "** new vehicle" +
      (count === 1 ? "" : "s") +
      " matching your search" +
      (alert.query ? ' for "' + alert.query + '"' : "") +
      ".",
    url: alert.searchUrl,
    color: 0x57f287,
    footer:
      remaining > 0
        ? { text: "...and " + remaining + " more vehicle" + (remaining === 1 ? "" : "s") }
        : undefined,
  };

  return {
    embeds: [header, ...vehicles.map((v) => vehicleEmbed(v, hidden, hiddenYards))],
    nonce: createHash("sha256")
      .update(groupId + ":" + alert.searchId)
      .digest("hex")
      .slice(0, 25),
    enforce_nonce: true,
  } as const;
}
