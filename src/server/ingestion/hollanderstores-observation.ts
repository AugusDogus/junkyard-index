import { createHash, randomUUID } from "node:crypto";
import type { CrawlBudget } from "./crawl-permit";
import { fetchCrawlDocument } from "./crawl-traffic";
import { uploadNativeDocument } from "./native-document-upload";
import { observeNativeSocket } from "./native-socket-observation";
import type { BristolStep } from "./bristol-delivery-receipt";
import type { HollanderstoresYard } from "./hollanderstores-yard-metadata";

// Match the five measured, size-bounded private Basic receiver placements.
const largeMiB = new Map<string, number>([
  ["aabcoautoparts", 24],
  ["flap", 26],
  ["nwaupiautoparts", 32],
  ["pascoauto", 27],
  ["strickerauto", 50],
]);

type Phase = "opening" | "closing";

export function observeHollanderCard(yard: HollanderstoresYard, phase: Phase) {
  const target = yard.websiteUrl + "VehicleDealerSearch";
  const logicalKeySha256 = createHash("sha256")
    .update(JSON.stringify(["hollanderstores", phase, yard.code, 1]))
    .digest("hex");
  let trace: ReturnType<typeof observeNativeSocket>["trace"] | undefined;
  let bytes: Uint8Array | undefined;
  let form: string | undefined;
  let eligible = false;
  let attempts = 0;

  const dispatch: typeof fetchCrawlDocument = async (url, init, code) => {
    attempts++;
    bytes = undefined;
    form =
      init.body instanceof URLSearchParams ? init.body.toString() : undefined;
    const sent = observeNativeSocket(url, "POST", () =>
      fetchCrawlDocument(url, init, code),
    );
    trace = sent.trace;
    const response = await sent.result;
    eligible =
      url === target &&
      code === yard.code &&
      init.method === "POST" &&
      form === "hdnChangeDisplay=card" &&
      response.url === target &&
      response.status === 200 &&
      !response.redirected &&
      !response.headers.has("content-range") &&
      response.headers.get("cf-mitigated")?.toLowerCase() !== "challenge" &&
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() === "text/html";
    return response;
  };

  return {
    identity: { phase, yard: yard.code },
    dispatch,
    // The ordinary reader owns validation, retries and its complete body. Capture
    // holds that same buffer only until the source has accepted the operation.
    received: (raw: Uint8Array) => {
      if (
        eligible &&
        raw.byteLength <= (largeMiB.get(yard.code) ?? 16) * 1024 * 1024
      )
        bytes = raw;
    },
    async retain(budget: CrawlBudget, step: BristolStep) {
      if (
        attempts !== 1 ||
        !eligible ||
        !form ||
        !bytes ||
        !trace ||
        trace.sends !== 1 ||
        trace.status !== 200 ||
        trace.sentAt === undefined ||
        trace.receivedAt === undefined ||
        trace.finishedAt === undefined
      )
        throw new Error(
          "The winning card POST has incomplete socket or body evidence.",
        );
      const attemptId = randomUUID();
      const day = new Date(trace.sentAt).toISOString().slice(0, 10);
      const times = {
        sentAt: trace.sentAt,
        receivedAt: trace.receivedAt,
        finishedAt: trace.finishedAt,
      };
      const sha256 = await uploadNativeDocument(
        budget,
        {
          source: "hollanderstores",
          runId: step.runId,
          day,
          attemptId,
          target,
          logicalKeySha256,
          localYards: [yard.code],
          wire: { method: "POST", body: form },
        },
        { status: 200, contentType: "text/html", bytes },
        { kind: "observed", ...times },
      );
      return {
        day,
        phase,
        yard: yard.code,
        attemptId,
        logicalKeySha256,
        ...times,
        sha256,
        bytes: bytes.byteLength,
      };
    },
  };
}

export type HollanderCardObservation = ReturnType<typeof observeHollanderCard>;
