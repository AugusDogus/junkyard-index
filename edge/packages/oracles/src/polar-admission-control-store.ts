import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createClient, type Transaction } from "@libsql/client";
import { createClient as createHttpClient } from "@libsql/client/web";
import { Config, Effect, Redacted, Schema } from "effect";
import { digest } from "./alert-transfer/layout.ts";
import { failed, safely } from "./auth-transfer/snapshot.ts";
import {
  Fields,
  Hash,
  recordOf,
  relations,
  tables,
  summary,
  type RecordImage,
} from "./polar-transfer/model.ts";
import { validateImage } from "./polar-transfer/validate.ts";

export const Grant = Schema.String.check(Schema.isUUID(4));

export const Scope = Schema.Struct({
  generation: Hash,
  environment: Schema.Literals(["sandbox", "production"]),
  organization_id: Schema.NonEmptyString,
  read_end: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u)),
});

export type Scope = typeof Scope.Type;

const State = Schema.Struct({
  ...Scope.fields,
  singleton: Schema.Literal(1),
  mode: Schema.Literals(["active", "fenced"]),
  grant_id: Schema.NullOr(Grant),
});

export const Action = Schema.Literals(["read", "fence", "emergency-fence", "activate"]);

export type Change =
  | { action: "read" }
  | { action: "fence" | "emergency-fence"; previous: string }
  | {
      action: "activate";
      previous: string | null;
      grant: string;
      digest: string;
      proof: "bootstrap" | "rollback-release";
    };

export const connectSource = Effect.fnUntraced(function* (target: "turso" | "sqlite") {
  if (target === "sqlite") {
    const path = yield* Config.NonEmptyString("POLAR_CONTROL_SQLITE");

    return yield* safely(
      () => createClient({ url: pathToFileURL(realpathSync(path)).href }),
      "Supply an existing synthetic SQLite image.",
    );
  }

  const url = yield* Config.NonEmptyString("TURSO_DATABASE_URL");
  const token = yield* Config.Redacted("TURSO_AUTH_TOKEN");
  const pinnedOrigin = yield* Config.NonEmptyString("POLAR_CONTROL_TURSO_ORIGIN");
  const pinnedToken = yield* Config.NonEmptyString("POLAR_CONTROL_TURSO_TOKEN_SHA256");

  return yield* safely(() => {
    const origin = new URL(url.replace(/^libsql:/u, "https:"));

    if (
      origin.protocol !== "https:" ||
      !origin.hostname.endsWith(".turso.io") ||
      origin.port ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      origin.origin !== pinnedOrigin ||
      digest(Redacted.value(token)) !== pinnedToken
    )
      throw failed(
        "Legacy Turso endpoint or credential differs from the independently pinned project deployment.",
      );

    return createHttpClient({
      url: origin.origin,
      authToken: Redacted.value(token),
      fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));

        if (url.origin !== pinnedOrigin)
          throw failed("Turso changed destinations during a pinned ownership operation.");

        return fetch(input, { ...init, redirect: "error" });
      },
    });
  }, "Cannot open the pinned Turso database.");
});

async function readSource(tx: Transaction, scope: Scope) {
  const image: RecordImage[] = [];

  for (const relation of relations) {
    const res = await tx.execute(`SELECT * FROM "${relation}"`);

    if (JSON.stringify(res.columns) !== JSON.stringify(Object.keys(tables[relation].fields)))
      throw failed("Legacy admission columns differ from the reviewed source migration.");

    for (const row of res.rows)
      image.push(recordOf(relation, Schema.decodeUnknownSync(Fields)(row)));
  }

  const rows = image.filter((r) => r.relation === "polar_admission_generation");
  const state = Schema.decodeUnknownSync(State)(rows[0]?.row_image);

  if (
    rows.length !== 1 ||
    state.generation !== scope.generation ||
    state.environment !== scope.environment ||
    state.organization_id !== scope.organization_id ||
    state.read_end !== scope.read_end ||
    (state.mode === "active" && !state.grant_id)
  )
    throw failed(
      "The legacy admission singleton differs from the pinned release scope or generation.",
    );

  const unsettledEffects = image.filter(
    (r) =>
      r.relation === "polar_admission_effect" &&
      r.row_image.status !== "confirmed" &&
      r.row_image.status !== "disabled",
  ).length;

  return {
    image,
    receipt: {
      stack: "legacy" as const,
      environment: state.environment,
      organizationId: state.organization_id,
      generation: state.generation,
      readEnd: state.read_end,
      mode: state.mode,
      grantId: state.grant_id,
      unsettledEffects,
      ledgerSha256: summary(image).digest,
    },
  };
}

export async function transition(tx: Transaction, scope: Scope, change: Change) {
  const { image, receipt } = await readSource(tx, scope);

  if (change.action === "read") return receipt;
  const active = change.action === "activate";
  const next = active ? "active" : "fenced";
  const grant = active ? change.grant : change.previous;

  if (change.action === "fence" && receipt.unsettledEffects)
    throw failed(
      "Legacy effects are still pending, claimed or uncertain. Drain verified work before handoff or use the emergency fence to stop ingress.",
    );

  if (receipt.mode === next && receipt.grantId === grant) return receipt;

  if (receipt.mode === next || receipt.grantId !== change.previous)
    throw failed(
      "Writer mode or previous grant changed. Read both owners again before proceeding.",
    );

  if (change.action === "activate") {
    if (
      change.grant === change.previous ||
      receipt.ledgerSha256 !== change.digest ||
      receipt.unsettledEffects
    )
      throw failed(
        "Activation requires a fresh grant, the exact frozen ledger and zero unsettled effects.",
      );

    // Recovery verified the complete image against its original sealed archive. Its exact
    // released digest can include receipts for owners removed before rollback.
    if (change.proof === "bootstrap") validateImage(image);
  }

  const update = await tx.execute({
    sql: `UPDATE polar_admission_generation SET mode=?,grant_id=?
    WHERE singleton=1 AND environment=? AND organization_id=? AND generation=? AND read_end=? AND mode=? AND grant_id IS ?`,
    args: [
      next,
      grant,
      scope.environment,
      scope.organization_id,
      scope.generation,
      scope.read_end,
      receipt.mode,
      change.previous,
    ],
  });

  if (update.rowsAffected !== 1)
    throw failed("Legacy writer compare-and-swap lost ownership. Read both fences again.");
  const after = await readSource(tx, scope);

  if (after.receipt.mode !== next || after.receipt.grantId !== grant)
    throw failed("Legacy writer transition failed its transaction readback.");

  return after.receipt;
}
