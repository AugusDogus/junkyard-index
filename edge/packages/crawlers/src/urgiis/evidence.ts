import { Schema } from "effect";
import { URGIIS_DOCUMENT_BYTES } from "./limits.ts";
import { directory } from "./discovery.ts";
import { cards, checkOwner } from "./documents.ts";
import { UrgiisControl, UrgiisRecord } from "./record.ts";
import { urgiisModelRoute, urgiisOwnedUrl, type UrgiisTenant } from "./tenant.ts";

export type UrgiisTask =
  | { kind: "owner" | "makes" | "arrivals" }
  | { kind: "menu"; make: UrgiisControl }
  | { kind: "model"; model: UrgiisControl };

const fields = {
  url: Schema.String,
  bytes: Schema.Natural.check(Schema.isLessThanOrEqualTo(URGIIS_DOCUMENT_BYTES)),
};

export const UrgiisEvidence = Schema.Union([
  Schema.Struct({ ...fields, kind: Schema.Literal("owner") }),
  Schema.Struct({
    ...fields,
    kind: Schema.Literals(["makes", "menu"]),
    controls: Schema.Array(UrgiisControl).check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  }),
  Schema.Struct({
    ...fields,
    kind: Schema.Literals(["arrivals", "model"]),
    records: Schema.Array(UrgiisRecord).check(Schema.isMaxLength(499)),
  }),
]);

export type UrgiisEvidence = typeof UrgiisEvidence.Type;

export const SavedUrgiisDocument = Schema.Struct({ url: Schema.String, html: Schema.String });

export type SavedUrgiisDocument = typeof SavedUrgiisDocument.Type;

function ownedRoute(path: string, tenant: UrgiisTenant, depth: number) {
  const url = urgiisOwnedUrl(path, tenant);
  const parts = url?.pathname.split("/").filter(Boolean);

  if (
    !url ||
    !parts ||
    url.pathname !== path ||
    parts[0] !== tenant.pathStyle ||
    parts.length !== depth
  )
    throw new Error("Invalid owned IIS directory route in checkpoint");

  return url.href;
}

export function taskUrl(tenant: UrgiisTenant, task: UrgiisTask) {
  switch (task.kind) {
    case "owner":
      return tenant.origin + tenant.ownerPath;
    case "makes":
      return tenant.origin + tenant.makesPath;
    case "arrivals":
      return tenant.origin + tenant.arrivalsPath;
    case "menu":
      return ownedRoute(task.make.path, tenant, 2);
    case "model":
      return ownedRoute(urgiisModelRoute(task.model.path, tenant).requestPath, tenant, 3);
  }
}

export function parseEvidence(
  tenant: UrgiisTenant,
  task: UrgiisTask,
  raw: SavedUrgiisDocument,
): UrgiisEvidence {
  if (raw.url !== taskUrl(tenant, task))
    throw new Error("Saved IIS response differs from the expected request URL");
  const meta = { url: raw.url, bytes: Buffer.byteLength(raw.html) };

  switch (task.kind) {
    case "owner":
      checkOwner(raw.html, tenant);

      return { ...meta, kind: task.kind };
    case "makes":
      return { ...meta, kind: task.kind, controls: directory(raw.html, tenant) };
    case "menu":
      return { ...meta, kind: task.kind, controls: directory(raw.html, tenant, task.make) };
    case "arrivals":
    case "model":
      return { ...meta, kind: task.kind, records: cards(raw.html, tenant, task.kind) };
  }
}

export function evidenceControls(receipt: UrgiisEvidence) {
  if (!("controls" in receipt)) throw new Error("IIS directory receipt lacks its controls");

  return receipt.controls;
}

export function evidenceRecords(receipt: UrgiisEvidence) {
  if (!("records" in receipt)) throw new Error("IIS donor receipt lacks its records");

  return receipt.records;
}
