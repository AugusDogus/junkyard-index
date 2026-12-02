import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { put } from "@vercel/blob";
import type { BristolStep } from "./bristol-delivery-receipt";

export type CaltonOrdinaryBody = { url: string; document: string };

export function caltonCaptureEnabled(): boolean {
  return (
    process.env.VERCEL === "1" &&
    process.env.VERCEL_ENV === "production" &&
    process.env.CALTON_PASSIVE_CAPTURE === "true"
  );
}

export function caltonRetentionRun(
  step: BristolStep | undefined,
): string | null {
  return step &&
    caltonCaptureEnabled() &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      step.runId,
    )
    ? step.runId
    : null;
}

export function caltonBodyKey(runId: string, url: string, sha256: string) {
  const route = createHash("sha256").update(url).digest("hex");
  return `calton-ordinary/${runId}/${route}/${sha256}.html.gz`;
}

/** Store the exact UTF-8 parser inputs outside the request lane. A private
 * archive failure holds replay eligibility and leaves the ordinary result intact. */
export async function retainCaltonBodies(
  runId: string,
  bodies: readonly CaltonOrdinaryBody[],
  token: string,
  write: (
    path: string,
    bytes: Buffer,
    options: Parameters<typeof put>[2],
  ) => Promise<{ pathname: string }> = put,
) {
  if (bodies.length === 0) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(
        bodies.map(async ({ url, document }) => {
          const raw = Buffer.from(document, "utf8");
          const sha256 = createHash("sha256").update(raw).digest("hex");
          const path = caltonBodyKey(runId, url, sha256);
          const result = await write(path, gzipSync(raw), {
            token,
            access: "private",
            addRandomSuffix: false,
            allowOverwrite: false,
            contentType: "application/gzip",
            abortSignal: controller.signal,
          });
          if (result.pathname !== path)
            throw Error("Calton Blob returned an unexpected pathname.");
        }),
      ).then((results) => {
        const failed = results.filter(
          (result) => result.status === "rejected",
        ).length;
        if (failed !== 0)
          console.warn("[Calton] Ordinary body archive writes need readback", {
            runId,
            failed,
          });
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          console.warn("[Calton] Ordinary body archive timed out", {
            runId,
            documents: bodies.length,
          });
          resolve();
        }, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
