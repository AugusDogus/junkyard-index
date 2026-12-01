import { Effect } from "effect";
import { HOLLANDER_YARDS, type HollanderYard } from "../src/hollanderstores/yards.ts";
import { collectHollanderPage } from "../src/hollanderstores/census-page.ts";
import { hollanderDrift } from "../src/hollanderstores/census-drift.ts";
import { assessHollanderYard } from "../src/hollanderstores/census-admission.ts";
import { receiveHollanderPost, rosterPost } from "../src/hollanderstores/request.ts";
import { hollanderProfileCases } from "./hollander-workerd-cases.ts";
import { hollanderProfileRejected } from "./hollander-profile-fixture.ts";

interface Env {
  ORIGIN: { fetch: (request: Request) => Promise<Response> };
}

async function profile(env: Env, yard: HollanderYard, rows: number, signal: AbortSignal) {
  const page = (phase: "opening" | "closing") =>
    Effect.runPromise(
      collectHollanderPage(yard, (number) =>
        receiveHollanderPost(
          rosterPost(yard, number),
          async ({ init }) => {
            const response = await env.ORIGIN.fetch(
              new Request("http://fixture.invalid/" + yard.code + "/" + phase, init),
            );

            // A service binding represents the fake native host in this process.
            return new Response(response.body, {
              status: response.status,
              headers: response.headers,
            });
          },
          signal,
        ),
      ),
      { signal },
    );

  const opening = await page("opening");
  const closing = await page("closing");

  if (opening.total !== rows || hollanderDrift(opening, closing) !== null)
    throw new Error("Synthetic opening and closing rosters did not reconcile.");
  const decision = assessHollanderYard(yard, opening, () => null, 2026, new Set());

  if (
    decision.kind !== "accepted" ||
    decision.stage.vehicles.length !== rows - hollanderProfileRejected(rows) ||
    decision.stage.observedVins.length !== hollanderProfileRejected(rows)
  )
    throw new Error("Synthetic Hollander publication and rejected identities did not reconcile.");

  return decision.tally;
}

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;

    if (path === "/ready") return new Response("ready");

    if (path !== "/stricker/complete" && path !== "/hollander-small/complete")
      return new Response(null, { status: 404 });
    const results = [];

    for (const sample of hollanderProfileCases.filter(
      (sample) => (sample.code === "strickerauto") === (path === "/stricker/complete"),
    )) {
      const yard = HOLLANDER_YARDS.find((y) => y.code === sample.code);

      if (!yard) throw new Error("Missing Hollander benchmark yard in the pinned registry.");
      results.push(await profile(env, yard, sample.rows, request.signal));
    }

    return Response.json(results);
  },
};
