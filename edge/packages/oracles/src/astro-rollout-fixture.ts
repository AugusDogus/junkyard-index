import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from "miniflare";
import { compiledWorker, contentType } from "./dashboard-rollout-fixture.ts";

async function siteFiles(dir: string) {
  const paths = ["/index.html", "/chains/index.html", "/404.html", "/icon.png", "/apple-icon.png"];

  for (const entry of await readdir(join(dir, "_astro"))) paths.push("/_astro/" + entry);

  return new Map(
    await Promise.all(paths.map(async (path) => [path, await readFile(join(dir, path))] as const)),
  );
}

type AstroSite = Awaited<ReturnType<typeof siteFiles>>;

function nativeAssets(files: AstroSite, request: Pick<Request, "url" | "method">) {
  const path = new URL(request.url).pathname;
  const bytes = files.get(path);

  if (!bytes) return new Response(null, { status: 404 });

  const type = path.endsWith(".html")
    ? "text/html; charset=utf-8"
    : path.endsWith(".png")
      ? "image/png"
      : contentType(path);

  return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), {
    headers: { "content-type": type, "content-length": String(bytes.length) },
  });
}

export async function astroRolloutFixture(
  oldSite: string,
  newSite: string,
  oldReader: string,
  newReader: string,
  key: string,
) {
  const [oldFiles, newFiles, older, newer] = await Promise.all([
    siteFiles(oldSite),
    siteFiles(newSite),
    compiledWorker(oldReader, "Marketing"),
    compiledWorker(newReader, "Marketing"),
  ]);

  function reader(name: string, code: V4WorkerOptions, files: AstroSite): V4WorkerOptions {
    return {
      ...code,
      name,
      bindings: { PARALLEL_ORACLE_KEY: key },
      r2Buckets: { DashboardAssets: "astro-rollout" },
      serviceBindings: {
        ASSETS: (request) => nativeAssets(files, request),
        Dashboard: () => new Response(null, { status: 503 }),
        Api: () => new Response(null, { status: 404 }),
        Account: () => new Response(null, { status: 503 }),
      },
    };
  }

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      workers: [reader("old", older, oldFiles), reader("new", newer, newFiles)],
    }),
  );

  return { mf, oldFiles, newFiles };
}
