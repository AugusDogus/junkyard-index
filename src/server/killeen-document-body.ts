import type { KilleenNeighbor } from "~/lib/killeen-slice";
import {
  killeenSha256,
  type NativeKilleenProof,
} from "./killeen-document-proof";

const approvedAssets = new Map([
  ["/_astro/public.CozDiqVv.css", "/_astro/PublicLayout.yfiJm9Yo.css"],
  [
    "/_astro/IoskeleyMono-Medium.BIFrFakf.woff2",
    "/_astro/IoskeleyMono-Medium.Bpg1BK7d.woff2",
  ],
  [
    "/_astro/IoskeleyMono-Regular.BQBQpo9E.woff2",
    "/_astro/IoskeleyMono-Regular.BGPjxFBJ.woff2",
  ],
  [
    "/_astro/yard-shell.astro_astro_type_script_index_0_lang.Da-t0yPx.js",
    "/_astro/yard-shell.astro_astro_type_script_index_0_lang.Da-t0yPx.js",
  ],
]);
const shellSha256 =
  "13eff574b1dc73fde7b9eab6621b990721e6c386608642b9cd87320f445abb2a";
const asset = /(?<=["'])\/_astro\/[^"'<>\s]+/g;
const nearbySection =
  /<section aria-labelledby="nearby-title"[^>]*>[^]*?<\/section>/g;
const nearbyRow =
  /<li [^>]*><a href="([^"]+)"[^>]*>[^]*?<span class="mt-1 block">([\d,]+ vehicles?)<\/span>[^]*?<\/a><\/li>/g;
const number = new Intl.NumberFormat("en-US");
const countLabel = (count: number) =>
  `${number.format(count)} vehicle${count === 1 ? "" : "s"}`;

export function killeenNearbyDigest(nearby: readonly KilleenNeighbor[]) {
  return killeenSha256(
    JSON.stringify(
      nearby.map(({ href, name, city, state, count, miles }) => [
        href,
        name,
        city,
        state,
        count,
        Math.round(miles),
      ]),
    ),
  );
}

export function approvedKilleenDocument(
  html: string,
  proof: NativeKilleenProof,
) {
  const paths = html.match(asset) ?? [];
  const assets = new Set(paths);
  return (
    killeenSha256(html) === proof.bodySha256 &&
    proof.shellSha256 === shellSha256 &&
    html.match(/\/_astro\//g)?.length === paths.length &&
    assets.size === approvedAssets.size &&
    [...assets].every((path) => approvedAssets.has(path)) &&
    html.includes(
      `<link rel="canonical" href="https://junkyardindex.com${proof.canonical}"`,
    ) &&
    html.includes('<meta name="robots" content="index, follow"')
  );
}

export function composeKilleenDocument(
  html: string,
  proof: NativeKilleenProof,
  nearby: readonly KilleenNeighbor[] | null,
) {
  if (!nearby || nearby.length !== 6 || !approvedKilleenDocument(html, proof))
    return null;
  const [section, duplicate] = html.matchAll(nearbySection);
  if (!section || duplicate) return null;
  const rows = [...section[0].matchAll(nearbyRow)];
  if (
    rows.length !== nearby.length ||
    section[0].match(/<a\b/g)?.length !== rows.length
  )
    return null;

  const trusted: KilleenNeighbor[] = [];
  const adjusted: string[] = [];
  for (const [index, row] of rows.entries()) {
    const neighbor = nearby[index];
    const label = row[2];
    if (!neighbor || !label || row[1] !== neighbor.href) return null;
    const nativeCount = Number(label.split(" ")[0]?.replaceAll(",", ""));
    if (
      !Number.isSafeInteger(nativeCount) ||
      nativeCount <= 0 ||
      countLabel(nativeCount) !== label
    )
      return null;
    // The digest also commits to name, city, state, and rounded distance in
    // this order. Only the six verified labels can take incumbent counts.
    trusted.push({ ...neighbor, count: nativeCount });
    adjusted.push(
      row[0].replace(
        `<span class="mt-1 block">${label}</span>`,
        `<span class="mt-1 block">${countLabel(neighbor.count)}</span>`,
      ),
    );
  }
  if (killeenNearbyDigest(trusted) !== proof.nearbySha256) return null;

  let rendered = section[0];
  for (const [index, row] of rows.entries()) {
    const replacement = adjusted[index];
    if (replacement === undefined) return null;
    rendered = rendered.replace(row[0], replacement);
  }
  return html
    .replace(section[0], () => rendered)
    .replace(asset, (path) => approvedAssets.get(path) ?? path);
}
