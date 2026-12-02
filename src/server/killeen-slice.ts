import { createHash } from "node:crypto";
import { BoundedWork } from "~/lib/bounded-work";
import { db } from "~/lib/db";
import {
  KILLEEN_PATH,
  matchesKilleenNearby,
  matchesKilleenPublication,
  type KilleenDocument,
} from "~/lib/killeen-slice";
import { YardName } from "~/lib/yard-name";
import { nearbyYards } from "~/lib/yard-nearby";
import { getHomepageYards } from "./homepage-yards";
import { loadHiddenSources } from "./source-control/hidden-sources";
import { readKilleenPublication } from "./killeen-publication";
import release from "./killeen-slice-release.json";

const READ_BUDGET_MS = 350;

function checkedDocument(document: (typeof release.documents)["first"]) {
  const body = document.html;
  const digest = createHash("sha256").update(body).digest("hex");
  return body && digest === document.sha256 ? body : null;
}

const documents = {
  first: checkedDocument(release.documents.first),
  second: checkedDocument(release.documents.second),
};

async function currentNearby(now: number) {
  const hidden = await loadHiddenSources(db, new Date(now));
  const directory = (await getHomepageYards(db, hidden)).flatMap((candidate) =>
    candidate.path ? [{ ...candidate, path: candidate.path }] : [],
  );
  const yard = directory.find(({ path }) => path.href === KILLEEN_PATH);
  if (!yard) return null;

  return nearbyYards(yard, directory).map(({ yard: neighbor, miles }) => ({
    href: neighbor.path.href,
    name: YardName.headline(neighbor.name, neighbor.operator),
    city: neighbor.city,
    state: neighbor.state,
    count: neighbor.vehicleCount,
    miles,
  }));
}

export async function serveKilleenSlice({ page, method }: KilleenDocument) {
  const html = documents[page];
  if (html === null) return null;

  const now = Date.now();
  if (now >= release.arrivalWindowEndsAt) return null;
  const proof = await BoundedWork.settle(
    Promise.all([readKilleenPublication(db, now), currentNearby(now)]),
    READ_BUDGET_MS,
  );
  if (proof.status !== "done") return null;
  const [publication, nearby] = proof.value;
  if (
    !matchesKilleenPublication(
      release.legacy,
      publication,
      Date.now(),
      release.arrivalWindowEndsAt,
    ) ||
    !matchesKilleenNearby(release.nearby, nearby)
  )
    return null;

  // A CDN hit would skip the next request's publication check.
  return new Response(method === "HEAD" ? null : html, {
    headers: {
      "cache-control": "private, no-store",
      "content-type": "text/html; charset=utf-8",
      "content-length": String(Buffer.byteLength(html)),
      "vercel-cdn-cache-control": "no-store",
    },
  });
}
