import { gzipSync } from "node:zlib";
import type { AutorecyclerCursor } from "./autorecycler-cursor";
import {
  ARIO_CUSTOMER_YARDS,
  arioLocationCode,
} from "./autorecycler-ario-yards";
import { AutorecyclerArioState } from "./autorecycler-ario-run";
import type { BristolStep } from "./bristol-delivery-receipt";
import {
  arioOrdinaryObservations,
  type ArioOrdinaryAttempt,
} from "./autorecycler-ordinary-observation";
import { ordinaryProviderDigest as hash } from "./ordinary-provider-archive";
import type { OrdinaryCheckpoint } from "./ordinary-provider-receipts";
import { retainPrivateCrawlBlob } from "./private-crawl-blob";
import { z } from "zod/v4";

type ReadCursor = Extract<AutorecyclerCursor, { phase: "ario-read" }>;
const pilot = new Set([
  "cfc-recycling",
  "cash-n-carry-pull-your-part-savannah-ga",
]);
export const arioOrdinaryCodes = ARIO_CUSTOMER_YARDS.filter(({ slug }) =>
  pilot.has(slug),
).map(arioLocationCode);

export function arioOrdinaryCaptureEnabled() {
  return (
    process.env.VERCEL === "1" &&
    process.env.VERCEL_ENV === "production" &&
    process.env.AUTORECYCLER_PASSIVE_CAPTURE === "true"
  );
}

export function configuredArioOrdinaryCapture(
  step: BristolStep | undefined,
  runId: string,
  cursor: AutorecyclerCursor,
  token: string,
  write = retainPrivateCrawlBlob,
) {
  if (
    !step ||
    step.runId !== runId ||
    !z.uuidv4().safeParse(runId).success ||
    !arioOrdinaryCaptureEnabled()
  )
    return null;

  if (cursor.phase === "ario") {
    const yard = ARIO_CUSTOMER_YARDS[cursor.yardIndex];
    if (!yard || !pilot.has(yard.slug)) return null;
    const code = arioLocationCode(yard);
    return {
      run: <A>(execute: () => Promise<A>) => execute(),
      async checkpoint(
        checkpoint: OrdinaryCheckpoint,
        _next: AutorecyclerCursor,
        _state: unknown,
        vehicles: readonly { vin: string; locationCode: string }[],
      ) {
        if (
          !vehicles.length ||
          vehicles.some(({ locationCode }) => locationCode !== code)
        )
          throw Error(
            "Ario ordinary pilot yard lacks its winning vehicle membership.",
          );
        const bytes = Buffer.from(
          JSON.stringify({
            version: 1,
            step,
            code,
            checkpointSha256: hash(checkpoint.after),
            accepted: vehicles.length,
            vinSha256: hash(
              JSON.stringify(vehicles.map(({ vin }) => vin).sort()),
            ),
          }),
        );
        await write(
          `ario-ordinary/v1/${runId}/yard/${yard.slug}/${hash(bytes)}.json.gz`,
          gzipSync(bytes),
          token,
          "application/gzip",
          "AutoRecycler",
        );
      },
    };
  }

  if (cursor.phase !== "ario-read") return null;
  const observations: ArioOrdinaryAttempt[] = [];

  return {
    run: <A>(execute: () => Promise<A>) =>
      arioOrdinaryObservations.run(observations, execute),
    async checkpoint(
      checkpoint: OrdinaryCheckpoint,
      next: AutorecyclerCursor,
      rawState: unknown,
    ) {
      if (next.phase !== "ario-read" && next.phase !== "ario")
        throw Error(
          "Ario ordinary evidence did not advance a rank checkpoint.",
        );

      const physical = observations.map(
        ({ trace, requestSha256, yards, offset, challenge }) => {
          const {
            method,
            target: url,
            sends,
            sentAt,
            receivedAt,
            finishedAt,
            status,
          } = trace;
          if (
            sends !== 1 ||
            sentAt === undefined ||
            receivedAt === undefined ||
            status === undefined ||
            challenge === undefined
          )
            throw Error(
              "Ario ordinary transport evidence does not bind one physical attempt.",
            );
          return {
            method,
            url,
            sentAt,
            receivedAt,
            finishedAt: finishedAt ?? null,
            status,
            challenge,
            requestSha256,
            yards,
            offset,
          };
        },
      );

      const retryAt =
        next.phase === "ario-read" ? (next.retryAt ?? null) : null;
      const closed = next.phase === "ario" ? readClosing(rawState) : null;
      const raw = Buffer.from(
        JSON.stringify({
          version: 1,
          step,
          asOf: cursor.freshness.asOf,
          before: { sha256: hash(checkpoint.before), ...rankCursor(cursor) },
          after: { sha256: hash(checkpoint.after), ...rankCursor(next) },
          pagesBefore: checkpoint.pagesBefore,
          pagesAfter: checkpoint.pagesAfter,
          retryAt,
          physical,
          closed,
        }),
      );

      if (raw.byteLength > 16 * 1024 * 1024)
        throw Error("Ario checkpoint exceeds the private capture limit.");

      const path = `ario-ordinary/v1/${runId}/${hash(raw)}.json.gz`;
      await write(
        path,
        gzipSync(raw),
        token,
        "application/gzip",
        "AutoRecycler",
      );
    },
  };
}

function rankCursor(
  cursor: ReadCursor | Extract<AutorecyclerCursor, { phase: "ario" }>,
) {
  return cursor.phase === "ario-read"
    ? {
        phase: cursor.phase,
        offset: cursor.offset,
        closing: cursor.closing,
        retryAt: cursor.retryAt ?? null,
      }
    : { phase: cursor.phase, yardIndex: cursor.yardIndex };
}

function readClosing(input: unknown) {
  const state = AutorecyclerArioState.parse(input);
  const yards = ARIO_CUSTOMER_YARDS.filter((yard) => pilot.has(yard.slug));
  return {
    directory: (state.directory ?? []).filter(({ id }) =>
      yards.some((yard) => yard.id === id),
    ),
    yards: yards.map(({ slug }) => ({
      slug,
      changed: state.changedYards?.[slug] !== undefined,
      windows: state.pages[slug] ?? {},
    })),
    requests: state.session.requests ?? 0,
  };
}
