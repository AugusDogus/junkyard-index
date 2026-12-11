import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { readPublicArchive } from "./public-archive.ts";
import { comparePublicPages } from "./public-page-comparison.ts";
import { readPublicDocument } from "./public-document.ts";

test("the private archive is judged from verified bytes, including redirects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "public-oracle-"));

  try {
    const body = '<link rel="canonical" href="/junkyards">';
    const file = "0123456789abcdef0123.gz";
    await Bun.write(join(dir, file), Bun.gzipSync(body));

    const row = {
      kind: "static",
      path: "/yards",
      file,
      time: "2026-11-30T15:00:00Z",
      status: 308,
      location: "/junkyards",
      sha256: createHash("sha256").update(body).digest("hex"),
      canonicals: ["/stale-manifest"],
    };

    const manifest = join(dir, "manifest.json");
    await Bun.write(manifest, JSON.stringify([row]));
    const pages = await Effect.runPromise(readPublicArchive(dir));
    expect(pages.get("/yards")?.canonicals).toEqual(["/junkyards"]);
    expect(pages.get("/yards")?.location).toBe("/junkyards");
    await Bun.write(manifest, JSON.stringify([row, row]));
    await expect(Effect.runPromise(readPublicArchive(dir))).rejects.toThrow("Duplicate path");
    await Bun.write(manifest, JSON.stringify([row]));
    await Bun.write(join(dir, file), Bun.gzipSync("changed"));
    await expect(Effect.runPromise(readPublicArchive(dir))).rejects.toThrow("SHA-256");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports changed metadata, HTTP behavior, missing paths and every sitemap entry difference", () => {
  const meta = (href: string) =>
    `<link rel="canonical" href="${href}"><script type="application/ld+json">{"url":"${href}"}</script><meta name="robots" content="${href}">`;

  const sitemap = (items: readonly string[]) =>
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${items
      .map((item) => {
        const [loc, lastmod] = item.split(" ");

        return `<url><loc>https://example.org/${loc}</loc><lastmod>${lastmod}</lastmod></url>`;
      })
      .join("")}</urlset>`;

  const page = (path: string, body: string, status = 200, location: string | null = null) =>
    [path, { status, location, ...Effect.runSync(readPublicDocument(path, body)) }] as const;

  const expected = new Map([
    page("/", meta("/")),
    page("/sitemap.xml", sitemap(["a 2026-11-30", "b 2026-11-29"])),
    page("/robots.txt", "User-agent: *\nAllow: /"),
    page("/yards", "", 308, "/junkyards"),
  ]);

  const actual = new Map([
    page("/", meta("/other"), 404, "/other"),
    page("/sitemap.xml", sitemap(["a 2026-11-29", "c 2026-11-29"])),
    page("/robots.txt", "User-agent: *\nDisallow: /"),
    page("/new", ""),
  ]);

  expect(
    comparePublicPages(expected, actual)
      .differences.map((d) => d.field)
      .sort(),
  ).toEqual([
    "canonicals",
    "directives",
    "extraPage",
    "extraSitemapUrl",
    "jsonld",
    "location",
    "missingPage",
    "missingSitemapUrl",
    "robots",
    "sitemapMetadata",
    "status",
  ]);
  const reordered = new Map(expected);
  const [path, value] = page("/sitemap.xml", sitemap(["b 2026-11-29", "a 2026-11-30"]));
  reordered.set(path, value);
  expect(comparePublicPages(expected, reordered)).toEqual({ compared: 4, differences: [] });
});

test("counts missing sitemap URLs when the HTTP response is a 404 document", () => {
  const path = "/cars/sitemap.xml";

  const sitemap =
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://junkyardindex.com/cars/ford</loc></url></urlset>';

  const page = (status: number, body: string) =>
    new Map([
      [path, { status, location: null, ...Effect.runSync(readPublicDocument(path, body, status)) }],
    ]);

  const result = comparePublicPages(page(200, sitemap), page(404, "Page not found"));
  expect(result.differences).toContainEqual({ path, field: "status", count: 1 });
  expect(result.differences).toContainEqual({ path, field: "missingSitemapUrl", count: 1 });
});

test("detects a changed policy, heading level or contact destination on a successful legal page", () => {
  const path = "/privacy";
  const policy = '<main><h1>Privacy</h1><p>Contact <a href="/contact">support</a>.</p></main>';

  const archive = (html: string) =>
    new Map([
      [path, { status: 200, location: null, ...Effect.runSync(readPublicDocument(path, html)) }],
    ]);

  const expected = archive(policy);
  expect(comparePublicPages(expected, archive(policy.replace("Contact ", "Contact\n ")))).toEqual({
    compared: 1,
    differences: [],
  });

  for (const changed of [
    policy.replace("Contact ", "Contact"),
    policy.replaceAll("h1", "h2"),
    policy.replace("/contact", "/"),
  ]) {
    expect(comparePublicPages(expected, archive(changed)).differences).toEqual([
      { path, field: "pageContent", count: 1 },
    ]);
  }
});

test("compares recovery links when both sites return 404 with the same crawler directive", () => {
  const path = "/retired-listing";

  const page = (href: string) => {
    const html = `<meta name="robots" content="noindex"><main><a href="${href}">Search inventory</a></main>`;

    return new Map([
      [
        path,
        { status: 404, location: null, ...Effect.runSync(readPublicDocument(path, html, 404)) },
      ],
    ]);
  };

  expect(comparePublicPages(page("/search"), page("/"))).toEqual({
    compared: 1,
    differences: [{ path, field: "pageContent", count: 1 }],
  });
});
