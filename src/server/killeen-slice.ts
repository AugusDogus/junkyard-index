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
import {
  approvedKilleenDocument,
  composeKilleenDocument,
  killeenNearbyDigest,
} from "./killeen-document-body";
import {
  killeenSha256,
  matchesNativeKilleenPublication,
  sameKilleenGeneration,
} from "./killeen-document-proof";
import {
  fetchKilleenDocument,
  killeenDocumentGrant,
  killeenPairExpiresAt,
  retainKilleenDocuments,
  storedKilleenDocuments,
} from "./killeen-document-store";
import release from "./killeen-slice-release.json";

const READ_BUDGET_MS = 350;

function checkedDocument(document: (typeof release.documents)["first"]) {
  const body = document.html;
  const digest = killeenSha256(body);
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

export async function refreshKilleenSlice() {
  const now = Date.now();
  const grant = killeenDocumentGrant(now);
  if (!grant) return "disabled";
  const attempt = await BoundedWork.settle(
    Promise.all([
      fetchKilleenDocument("first", grant),
      fetchKilleenDocument("second", grant),
      readKilleenPublication(db, now),
      currentNearby(now),
    ]),
    5_000,
  );
  if (attempt.status !== "done") return "unavailable";
  const [first, second, publication, nearby] = attempt.value;
  const verifiedAt = Date.now();
  if (
    !first ||
    !second ||
    !nearby ||
    !sameKilleenGeneration(first.proof, second.proof) ||
    !matchesNativeKilleenPublication(
      first.proof,
      publication,
      "first",
      verifiedAt,
    ) ||
    !matchesNativeKilleenPublication(
      second.proof,
      publication,
      "second",
      verifiedAt,
    ) ||
    !composeKilleenDocument(first.html, first.proof, nearby) ||
    !composeKilleenDocument(second.html, second.proof, nearby)
  )
    return "unavailable";
  return (await retainKilleenDocuments(grant, {
    first,
    second,
    incumbentNearbySha256: killeenNearbyDigest(nearby),
  }))
    ? "stored"
    : "unavailable";
}

export async function serveKilleenSlice({ page, method }: KilleenDocument) {
  const now = Date.now();
  const grant = killeenDocumentGrant(now);
  if (!grant && now >= release.arrivalWindowEndsAt) return null;
  const proof = await BoundedWork.settle(
    Promise.all([
      readKilleenPublication(db, now),
      currentNearby(now),
      grant
        ? storedKilleenDocuments(
            grant,
            AbortSignal.timeout(READ_BUDGET_MS),
          ).catch(() => null)
        : Promise.resolve(null),
    ]),
    READ_BUDGET_MS,
  );
  if (proof.status !== "done") return null;
  const [publication, nearby, rolling] = proof.value;
  const verifiedAt = Date.now();
  if (
    grant &&
    rolling &&
    nearby &&
    rolling.incumbentNearbySha256 === killeenNearbyDigest(nearby) &&
    killeenPairExpiresAt(rolling, grant) > verifiedAt &&
    sameKilleenGeneration(rolling.first.proof, rolling.second.proof) &&
    matchesNativeKilleenPublication(
      rolling.first.proof,
      publication,
      "first",
      verifiedAt,
    ) &&
    matchesNativeKilleenPublication(
      rolling.second.proof,
      publication,
      "second",
      verifiedAt,
    )
  ) {
    const candidate = rolling[page];
    const sibling = rolling[page === "first" ? "second" : "first"];
    const html = composeKilleenDocument(
      candidate.html,
      candidate.proof,
      nearby,
    );
    if (
      html &&
      approvedKilleenDocument(sibling.html, sibling.proof) &&
      Date.now() - now < READ_BUDGET_MS &&
      Date.now() < killeenPairExpiresAt(rolling, grant)
    )
      return documentResponse(method, html);
  }

  const html = documents[page];
  if (
    !html ||
    !matchesKilleenPublication(
      release.legacy,
      publication,
      verifiedAt,
      release.arrivalWindowEndsAt,
    ) ||
    !matchesKilleenNearby(release.nearby, nearby)
  )
    return null;
  return documentResponse(method, html);
}

function documentResponse(method: KilleenDocument["method"], html: string) {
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
