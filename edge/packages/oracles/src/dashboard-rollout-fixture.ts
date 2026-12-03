import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from "miniflare";

const workerEntries = {
  Dashboard: "dashboard-dashboard.js",
  Marketing: "marketing.js",
  SourcePauseMirror: "source-pause-mirror.js",
};

export async function compiledWorker(
  cloud: string,
  kind: keyof typeof workerEntries,
): Promise<V4WorkerOptions> {
  const dir = join(cloud, ".alchemy/bundles", kind + "Budget");
  const entry = workerEntries[kind];
  const chunks = (await readdir(dir)).filter((file) => file.endsWith(".js") && file !== entry);

  return {
    modulesRoot: dir,
    modules: await Promise.all(
      [entry, ...chunks].map(async (name) => ({
        type: "ESModule" as const,
        path: join(dir, name),
        contents: await readFile(join(dir, name), "utf8"),
      })),
    ),
    compatibilityDate: "2026-09-08",
    compatibilityFlags: ["nodejs_compat", "no_brotli_content_encoding"],
    outboundService: () => new Response(null, { status: 403 }),
  };
}

async function clientAssets(cloud: string) {
  const dir = join(cloud, "web/dist/client/assets");

  return new Map(
    await Promise.all(
      (await readdir(dir)).map(async (name) => [name, await readFile(join(dir, name))] as const),
    ),
  );
}

export function contentType(name: string) {
  if (name.endsWith(".js")) return "text/javascript";

  return name.endsWith(".css") ? "text/css" : "font/woff2";
}

export type ClientAssets = Awaited<ReturnType<typeof clientAssets>>;

function reader(
  name: string,
  worker: V4WorkerOptions,
  assets: ClientAssets,
  dashboard: string,
  oracle: string,
): V4WorkerOptions {
  return {
    ...worker,
    name,
    bindings: { PARALLEL_ORACLE_KEY: oracle },
    r2Buckets: {
      DashboardAssets: name.startsWith("before-") ? "unpublished-assets" : "dashboard-assets",
    },
    serviceBindings: {
      Dashboard: dashboard,
      Account: () => new Response(null, { status: 500 }),
      Api: "inventory-api",
      ASSETS: (request) => {
        const url = new URL(request.url),
          key = basename(url.pathname);

        const body = assets.get(key);

        if (url.pathname !== "/assets/" + key || !body) return new Response(null, { status: 404 });

        return new Response(request.method === "HEAD" ? null : new Uint8Array(body), {
          headers: { "content-type": contentType(key), "content-length": String(body.length) },
        });
      },
    },
  };
}

export async function rolloutFixture(
  oldCloud: string,
  newCloud: string,
  oldBridge: string,
  newBridge: string,
  oracle: string,
) {
  const [
    oldDashboard,
    newDashboard,
    oldMarketing,
    newMarketing,
    oldMarketingBridge,
    newMarketingBridge,
    oldAssets,
    newAssets,
  ] = await Promise.all([
    compiledWorker(oldCloud, "Dashboard"),
    compiledWorker(newCloud, "Dashboard"),
    compiledWorker(oldCloud, "Marketing"),
    compiledWorker(newCloud, "Marketing"),
    compiledWorker(oldBridge, "Marketing"),
    compiledWorker(newBridge, "Marketing"),
    clientAssets(oldCloud),
    clientAssets(newCloud),
  ]);

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        reader("before-forward", oldMarketing, oldAssets, "new-dashboard", oracle),
        reader("before-rollback", newMarketing, newAssets, "old-dashboard", oracle),
        reader("forward", oldMarketingBridge, oldAssets, "new-dashboard", oracle),
        reader("rollback", newMarketingBridge, newAssets, "old-dashboard", oracle),
        { ...oldDashboard, name: "old-dashboard" },
        { ...newDashboard, name: "new-dashboard" },
        {
          name: "inventory-api",
          modules: true,
          scriptPath: fileURLToPath(new URL("./dashboard-rollout-api.mjs", import.meta.url)),
          compatibilityDate: "2026-09-08",
        },
      ],
      cf: false,
    }),
  );

  return { mf, oldAssets, newAssets };
}
