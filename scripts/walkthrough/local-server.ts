import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";

/**
 * The local production build the signed-in flows run against. It lives in
 * its own git worktree (never the checkout you work in), at the ref under
 * test, with the walkthrough's signed-in scaffold applied to the build tree
 * only. The scaffold is never committed to src/ and never ships: production
 * builds run from a clean checkout without these edits, and even in the
 * build tree it does nothing unless WALKTHROUGH_FAKE_SIGNED_IN=1. With it, a
 * request renders signed in only when it carries the walkthrough cookie, so
 * the same server also serves the guest flows as a guest.
 */

/** One text replacement in the build tree. Each `from` must occur exactly once. */
type ScaffoldEdit = { file: string; from: string; to: string };

const FAKE_FLAG = 'process.env.WALKTHROUGH_FAKE_SIGNED_IN === "1"';

/** The cookie the signed-in flows set; see `fakeSignedIn`. */
export const FAKE_SIGNED_IN_COOKIE = "walkthrough_signed_in";

/** The fake-flag test plus the cookie, read from a `Headers` expression. */
const fakeSignedIn = (headers: string) =>
  `(${FAKE_FLAG} && /(?:^|;\\s*)${FAKE_SIGNED_IN_COOKIE}=1(?:;|$)/.test(${headers}.get("cookie") ?? ""))`;

export const SCAFFOLD: readonly ScaffoldEdit[] = [
  // /search renders as signed in (saved searches, account menu)...
  {
    file: "src/app/search/page.tsx",
    from: "  const isLoggedIn = Boolean(session?.user);\n",
    to: `  const isLoggedIn = Boolean(session?.user) || ${fakeSignedIn("reqHeaders")};\n`,
  },
  // ...but asks Polar for a plan only for a real session...
  {
    file: "src/app/search/page.tsx",
    from: "    isLoggedIn\n      ? api.subscription.getAccountOverview.prefetch()",
    to: "    session?.user\n      ? api.subscription.getAccountOverview.prefetch()",
  },
  // ...and never runs a server search for the fake one (which also keeps the
  // signed-in render grant, gated on serverSearch === "search", unissued).
  // No leading indent, so moving the call does not break the anchor.
  {
    file: "src/app/search/page.tsx",
    from: 'visitor: isLoggedIn ? "signed-in" : "guest",',
    to: 'visitor: session?.user ? "signed-in" : "guest",',
  },
  // The header shows the fake buyer's avatar menu.
  {
    file: "src/components/Header.tsx",
    from: '<HeaderContent auth={{ kind: "server", user: session?.user ?? null }} />',
    to: `<HeaderContent auth={{ kind: "server", user: session?.user ?? (${fakeSignedIn("(await headers())")} ? { name: "Walkthrough Buyer", email: "buyer@example.invalid", image: null } : null) }} />`,
  },
  // Production's index is ready for every search feature; the build cannot read its settings.
  {
    file: "src/server/ingestion/search-index-readiness.ts",
    from: "async function readSearchIndexCapabilities(): Promise<SearchIndexCapabilities> {\n  try {\n",
    to: `async function readSearchIndexCapabilities(): Promise<SearchIndexCapabilities> {\n  if (${FAKE_FLAG}) return { makeAliasesReady: true, vinPatternSearchReady: true, booleanOrSearchReady: true, newestSortReady: true };\n  try {\n`,
  },
];

/**
 * Environment for the build and server. Every metered or outside service the
 * walkthrough never needs (Algolia, Polar, Resend, PostHog, Upstash, Blob,
 * Hyperbrowser, Discord, the Better Stack heartbeat) gets a
 * value no service accepts, so nothing the local server does can spend a
 * search, create a customer, send mail or bill a command, even on a code
 * path the flows do not expect. Turso, auth and the rest come from the
 * primary checkout's .env.local (the dev database). Next lets these win
 * over .env.local.
 */
const SAFE_ENV: Record<string, string> = {
  NEXT_PUBLIC_ALGOLIA_APP_ID: "WALKTHRU00",
  ALGOLIA_SEARCH_API_KEY: "walkthrough-not-a-key",
  ALGOLIA_SEARCH_PARENT_API_KEY: "walkthrough-not-a-key",
  ALGOLIA_WRITE_API_KEY: "walkthrough-not-a-key",
  POLAR_ACCESS_TOKEN: "walkthrough-not-a-token",
  RESEND_API_KEY: "re_walkthrough_not_a_key",
  NEXT_PUBLIC_POSTHOG_KEY: "phc_walkthrough_disabled",
  UPSTASH_REDIS_REST_URL: "https://walkthrough.invalid",
  UPSTASH_REDIS_REST_TOKEN: "walkthrough-not-a-token",
  BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_walkthrough_not_a_token",
  HYPERBROWSER_API_KEY: "walkthrough-not-a-key",
  DISCORD_BOT_TOKEN: "walkthrough-not-a-token",
  BETTERSTACK_HEARTBEAT_URL: "https://walkthrough.invalid/heartbeat",
  // Off: no SSR search witness and no signed-in render grant.
  BUYER_SSR_WITNESS_START_UTC: "",
  // Empty wins over .env files, so the build uploads no source maps.
  SENTRY_AUTH_TOKEN: "",
  NEXT_TELEMETRY_DISABLED: "1",
};

/** Refuses every Algolia hostname inside Node and logs the attempt. */
const BLOCK_ALGOLIA = `const dns = require("node:dns");
const fs = require("node:fs");
const log = process.env.WALKTHROUGH_ALGOLIA_BLOCK_LOG;
const blocked = (host) => /(^|\\.)(algolia\\.net|algolianet\\.com|algolia\\.io)\\.?$/i.test(String(host));
const note = (host) => { if (log) fs.appendFileSync(log, new Date().toISOString() + " " + host + "\\n"); };
const refuse = (host) => Object.assign(new Error("walkthrough blocked " + host), { code: "ENOTFOUND" });
const lookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (blocked(host)) { note(host); const cb = rest[rest.length - 1]; if (typeof cb === "function") return process.nextTick(cb, refuse(host)); }
  return lookup.call(this, host, ...rest);
};
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = async function (host, ...rest) {
  if (blocked(host)) { note(host); throw refuse(host); }
  return lookupPromise.call(this, host, ...rest);
};
`;

export type LocalServer = {
  baseUrl: string;
  sha: string;
  buildDir: string;
  built: boolean;
  /** Algolia lookups the server tried and the block refused (should be none). */
  blockedAlgoliaLookups(): string[];
  stop(): Promise<void>;
};

export type LocalFailure = { step: string; message: string };

function run(
  command: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  logFile?: string,
) {
  const out = logFile ? openSync(logFile, "a") : "pipe";
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    stdio: ["ignore", out, out],
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
    server.on("error", reject);
  });
}

const MARKER = ".walkthrough-build-tree";

/**
 * Prepares the build tree at `ref`, builds it when the commit or scaffold
 * changed, and starts `next start` on a free port. Returns a failure value
 * naming the step instead of throwing.
 */
export async function startLocalServer(options: {
  repoRoot: string;
  ref: string;
  buildDir: string;
  envFrom: string;
  log: (line: string) => void;
}): Promise<
  { ok: true; server: LocalServer } | { ok: false; failure: LocalFailure }
> {
  const { repoRoot, ref, envFrom, log } = options;
  const buildDir = resolve(options.buildDir);
  const fail = (step: string, message: string) => ({
    ok: false as const,
    failure: { step, message },
  });

  const revParse = run(
    "git",
    ["rev-parse", "--verify", `${ref}^{commit}`],
    repoRoot,
  );
  if (!revParse.ok)
    return fail(
      "resolve ref",
      `git could not resolve ${ref}: ${revParse.output}. Fetch it (git fetch origin main) or pass --ref.`,
    );
  const sha = revParse.output.split("\n").at(-1) ?? "";

  if (!existsSync(buildDir)) {
    mkdirSync(dirname(buildDir), { recursive: true });
    const added = run(
      "git",
      ["worktree", "add", "--detach", buildDir, sha],
      repoRoot,
    );
    if (!added.ok) return fail("create build worktree", added.output);
    writeFileSync(
      join(buildDir, MARKER),
      "Created by scripts/walkthrough. Safe to delete with git worktree remove --force.\n",
    );
  } else if (!existsSync(join(buildDir, MARKER))) {
    return fail(
      "reuse build worktree",
      `${buildDir} exists but was not created by the walkthrough (no ${MARKER}). Nothing was changed there. Pass another --build-dir or remove it.`,
    );
  } else {
    // The tree is the walkthrough's own; this drops only its scaffold edits.
    const checkout = run(
      "git",
      ["checkout", "--force", "--detach", sha],
      buildDir,
    );
    if (!checkout.ok) return fail("check out build worktree", checkout.output);
  }

  for (const edit of SCAFFOLD) {
    const path = join(buildDir, edit.file);
    const source = readFileSync(path, "utf8");
    const count = source.split(edit.from).length - 1;
    if (count !== 1)
      return fail(
        "apply signed-in scaffold",
        `${edit.file} has ${count} copies of the text the scaffold replaces (wanted 1), so the code it fakes changed at ${sha.slice(0, 8)}. Update SCAFFOLD in scripts/walkthrough/local-server.ts. Nothing was built.`,
      );
    writeFileSync(path, source.replace(edit.from, edit.to));
  }
  // Only the dev .env.local. The primary checkout's .env holds production
  // credentials (the production database among them), and Next would fill
  // any key .env.local lacks from it, so the build never sees that file.
  const prodEnv = join(buildDir, ".env");
  if (lstatSync(prodEnv, { throwIfNoEntry: false })?.isSymbolicLink())
    unlinkSync(prodEnv);
  if (existsSync(prodEnv))
    return fail(
      "link env",
      `${prodEnv} exists. The walkthrough build must not read production credentials; delete it and run again. Nothing was built.`,
    );
  const devEnv = join(envFrom, ".env.local");
  if (existsSync(devEnv) && !existsSync(join(buildDir, ".env.local")))
    symlinkSync(devEnv, join(buildDir, ".env.local"));
  if (!existsSync(join(buildDir, ".env.local")))
    return fail(
      "link env",
      `No .env.local in ${envFrom}. The local build needs the dev database credentials from the primary checkout.`,
    );

  const scratch = join(buildDir, ".walkthrough");
  mkdirSync(scratch, { recursive: true });
  const blockFile = join(scratch, "block-algolia.cjs");
  writeFileSync(blockFile, BLOCK_ALGOLIA);
  const blockLog = join(scratch, "blocked-algolia.log");
  writeFileSync(blockLog, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...SAFE_ENV,
    NODE_OPTIONS: `--require ${blockFile}`,
    WALKTHROUGH_ALGOLIA_BLOCK_LOG: blockLog,
  };
  delete env.VERCEL_ENV;
  delete env.SKIP_ENV_VALIDATION;
  for (const key of Object.keys(env))
    if (key.startsWith("WALKTHROUGH_FAKE")) delete env[key];

  const stamp = createHash("sha256")
    .update(JSON.stringify({ sha, SCAFFOLD, SAFE_ENV }))
    .digest("hex");
  const stampFile = join(scratch, "build-stamp");
  const built = !(
    existsSync(stampFile) &&
    readFileSync(stampFile, "utf8") === stamp &&
    existsSync(join(buildDir, ".next", "BUILD_ID"))
  );
  if (built) {
    log(`Installing dependencies in ${buildDir}...`);
    const install = run(
      "bun",
      ["install", "--frozen-lockfile"],
      buildDir,
      env,
      join(scratch, "install.log"),
    );
    if (!install.ok)
      return fail(
        "install dependencies",
        `bun install failed; see ${join(scratch, "install.log")}.`,
      );
    log(`Building ${sha.slice(0, 8)} with next build (a few minutes)...`);
    const build = run(
      "node",
      ["node_modules/next/dist/bin/next", "build"],
      buildDir,
      env,
      join(scratch, "build.log"),
    );
    if (!build.ok)
      return fail(
        "next build",
        `next build failed; see ${join(scratch, "build.log")}.`,
      );
    writeFileSync(stampFile, stamp);
  } else {
    log(`Reusing the build of ${sha.slice(0, 8)} in ${buildDir}.`);
  }

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverLog = openSync(join(scratch, "server.log"), "a");
  const child: ChildProcess = spawn(
    "node",
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    {
      cwd: buildDir,
      env: {
        ...env,
        WALKTHROUGH_FAKE_SIGNED_IN: "1",
        NEXT_PUBLIC_APP_URL: baseUrl,
      },
      stdio: ["ignore", serverLog, serverLog],
      detached: true,
    },
  );
  const pid = child.pid;
  if (pid === undefined)
    return fail("start server", "next start did not start (no PID).");
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });

  const stop = async () => {
    if (exited) return;
    // The server runs in its own process group, which only it and its children share.
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      return;
    }
    for (let i = 0; i < 50 && !exited; i += 1)
      await new Promise((wait) => setTimeout(wait, 100));
    if (!exited) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  };

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (exited)
      return fail(
        "start server",
        `next start exited; see ${join(scratch, "server.log")}.`,
      );
    try {
      const response = await fetch(`${baseUrl}/pricing`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status < 500) break;
    } catch {
      // Not listening yet.
    }
    await new Promise((wait) => setTimeout(wait, 500));
  }
  if (Date.now() >= deadline) {
    await stop();
    return fail(
      "start server",
      `${baseUrl} did not answer within 90 s; see ${join(scratch, "server.log")}.`,
    );
  }
  log(`Local build ${sha.slice(0, 8)} is serving ${baseUrl} (pid ${pid}).`);
  return {
    ok: true,
    server: {
      baseUrl,
      sha,
      buildDir,
      built,
      blockedAlgoliaLookups: () =>
        readFileSync(blockLog, "utf8").split("\n").filter(Boolean),
      stop,
    },
  };
}
