import { expect, test } from "bun:test";
import { Predicate } from "effect";
import {
  deletePreviewBranch,
  ensurePreviewBranch,
  type PreviewBranchCredentials,
  waitForPreviewBranchConnection,
} from "./preview-branch.ts";

test("rejects non-preview branch names before making any API call", async () => {
  let called = false;

  const fetchImpl = async () => {
    called = true;

    return new Response(null, { status: 500 });
  };

  for (const name of ["main", "production", "pr-", "pr-123-extra", "pr-1/sub"]) {
    await expect(ensurePreviewBranch("tok:sec", name, { fetchImpl })).rejects.toThrow(
      "Refusing non-preview PlanetScale branch name",
    );

    await expect(deletePreviewBranch("tok:sec", name, { fetchImpl })).rejects.toThrow(
      "Refusing non-preview PlanetScale branch name",
    );
  }

  expect(called).toBe(false);
});

test("creates a single-node PS-5 branch from the newest successful backup and provisions a role", async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  let pollCount = 0;

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const body = Predicate.isString(init?.body) ? init.body : undefined;
    calls.push({ method, url, ...(body !== undefined ? { body } : undefined) });

    if (method === "GET" && url.endsWith("/branches/pr-961")) {
      pollCount += 1;

      if (pollCount === 1) return new Response("not found", { status: 404 });

      return Response.json({
        id: "br961",
        name: "pr-961",
        state: pollCount >= 3 ? "ready" : "pending",
        ready: pollCount >= 3,
        production: true,
      });
    }

    if (method === "POST" && url.endsWith("/branches/pr-961/demote")) {
      return Response.json({
        id: "br961",
        name: "pr-961",
        state: "ready",
        ready: true,
        production: false,
      });
    }

    if (method === "GET" && url.includes("/branches/main/backups")) {
      return Response.json({
        data: [
          { id: "old-ok", state: "success", created_at: "2026-12-16T06:00:00Z" },
          { id: "newest-failed", state: "failed", created_at: "2026-12-17T12:00:00Z" },
          { id: "newest-ok", state: "success", created_at: "2026-12-17T06:20:00Z" },
        ],
      });
    }

    if (method === "POST" && url.endsWith("/branches")) {
      return Response.json({
        id: "br961",
        name: "pr-961",
        state: "pending",
        ready: false,
      });
    }

    if (method === "GET" && url.endsWith("/branches/pr-961/roles")) {
      return Response.json({ data: [] });
    }

    if (method === "POST" && url.endsWith("/branches/pr-961/roles")) {
      return Response.json({
        id: "role1",
        name: "preview-runtime",
        username: "pscale_api_role1.br961",
        password: "secret+value",
        access_host_url: "us-east-1.pg.psdb.cloud",
        database_url: "postgresql://pscale_api_role1.br961:@us-east-1.pg.psdb.cloud:5432/postgres",
      });
    }

    return new Response("unexpected", { status: 500 });
  };

  const creds = await ensurePreviewBranch("id123:tok456", "pr-961", {
    fetchImpl,
    probeConnection: async () => {},
    sleepImpl: async () => {},
    pollIntervalMs: 1,
    rolePollIntervalMs: 1,
    rolePollMaxAttempts: 2,
    log: () => {},
  });

  expect(creds).toEqual({
    branch: "pr-961",
    created: true,
    host: "us-east-1.pg.psdb.cloud",
    database: "postgres",
    user: "pscale_api_role1.br961",
    password: "secret+value",
    migrationUrl:
      "postgresql://pscale_api_role1.br961:secret%2Bvalue@us-east-1.pg.psdb.cloud:5432/postgres?sslmode=verify-full",
  });

  const createCall = calls.find((call) => call.method === "POST" && call.url.endsWith("/branches"));
  expect(JSON.parse(createCall?.body ?? "{}")).toEqual({
    name: "pr-961",
    parent_branch: "main",
    backup_id: "newest-ok",
    cluster_size: "PS_5_AWS_ARM",
    replicas: 0,
  });

  const demoteCall = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/branches/pr-961/demote"),
  );

  expect(demoteCall).toBeDefined();

  const roleCall = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/branches/pr-961/roles"),
  );

  expect(JSON.parse(roleCall?.body ?? "{}")).toEqual({
    name: "preview-runtime",
    inherited_roles: ["postgres"],
  });
});

test("reuses an existing ready branch and prefers resetting rewrite-migrations role", async () => {
  const calls: string[] = [];

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${url}`);

    if (url.endsWith("/branches/pr-962")) {
      return Response.json({ id: "br962", name: "pr-962", state: "ready", ready: true });
    }

    if (url.endsWith("/branches/pr-962/roles")) {
      return Response.json({
        data: [
          { id: "r-prod", name: "rewrite-prod-runtime" },
          { id: "r-mig", name: "rewrite-migrations" },
          { id: "r-prev", name: "preview-runtime" },
        ],
      });
    }

    if (init?.method === "POST" && url.endsWith("/branches/pr-962/roles/r-mig/reset")) {
      return Response.json({
        id: "r-mig",
        name: "rewrite-migrations",
        username: "pscale_api_r_mig.br962",
        password: "rotated-password",
        access_host_url: "us-east-1.pg.psdb.cloud",
        database_url: null,
      });
    }

    return new Response("unexpected", { status: 500 });
  };

  const creds = await ensurePreviewBranch("id123:tok456", "pr-962", {
    fetchImpl,
    probeConnection: async () => {},
    sleepImpl: async () => {},
    log: () => {},
  });

  expect(creds.created).toBe(false);
  expect(creds.user).toBe("pscale_api_r_mig.br962");
  expect(creds.password).toBe("rotated-password");
  expect(calls.some((entry) => entry.includes("/roles/r-mig/reset"))).toBe(true);
});

test("waits for cloned rewrite-migrations role when PlanetScale finishes role import after ready", async () => {
  let roleListCalls = 0;

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith("/branches/pr-966")) {
      return Response.json({ id: "br966", name: "pr-966", state: "ready", ready: true });
    }

    if (url.endsWith("/branches/pr-966/roles")) {
      roleListCalls += 1;

      if (roleListCalls < 3) return Response.json({ data: [] });

      return Response.json({
        data: [{ id: "r-mig", name: "rewrite-migrations" }],
      });
    }

    if (init?.method === "POST" && url.endsWith("/branches/pr-966/roles/r-mig/reset")) {
      return Response.json({
        id: "r-mig",
        name: "rewrite-migrations",
        username: "pscale_api_ki9vsffq2d06.br966",
        password: "owner-password",
        access_host_url: "us-east-4.pg.psdb.cloud",
        database_url: null,
      });
    }

    return new Response("unexpected", { status: 500 });
  };

  const creds = await ensurePreviewBranch("id123:tok456", "pr-966", {
    fetchImpl,
    probeConnection: async () => {},
    sleepImpl: async () => {},
    rolePollIntervalMs: 1,
    rolePollMaxAttempts: 5,
    log: () => {},
  });

  expect(roleListCalls).toBe(3);
  expect(creds.user).toBe("pscale_api_ki9vsffq2d06.br966");
  expect(creds.password).toBe("owner-password");
});

test("deletePreviewBranch treats 204 and 404 as success", async () => {
  for (const status of [204, 404]) {
    await expect(
      deletePreviewBranch("id123:tok456", "pr-963", {
        fetchImpl: async () => new Response(null, { status }),
        log: () => {},
      }),
    ).resolves.toBeUndefined();
  }
});

const sampleCreds: PreviewBranchCredentials = {
  branch: "pr-1355",
  created: true,
  host: "us-east-1.pg.psdb.cloud",
  database: "postgres",
  user: "pscale_api_role1.br1355",
  password: "super-secret-password",
  migrationUrl:
    "postgresql://pscale_api_role1.br1355:super-secret-password@us-east-1.pg.psdb.cloud:5432/postgres?sslmode=verify-full",
};

test("waitForPreviewBranchConnection retries SASL 08P01 and requires consecutive successes", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  const logs: string[] = [];

  await waitForPreviewBranchConnection(sampleCreds, {
    connectPollIntervalMs: 2_000,
    connectPollMaxAttempts: 10,
    connectRequiredSuccesses: 2,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    log: (message) => {
      logs.push(message);
    },
    probeConnection: async () => {
      attempts += 1;

      if (attempts === 1) {
        throw Object.assign(new Error("SASL authentication failed"), { code: "08P01" });
      }

      if (attempts === 2) {
        // First pooler node accepts, next attempt simulates split propagation on a sibling node.
        return;
      }

      if (attempts === 3) {
        // Matches Effect v4 SqlError where both top.cause and top.reason point to the Reason
        // wrapper, while the Postgres SASL error + SQLSTATE live on top.reason.cause.
        const reason = {
          message: "PgConnection: Failed to connect",
          cause: {
            message: "SASL authentication failed for super-secret-password",
            code: "08P01",
          },
        };

        throw {
          message: "PgConnection: Failed to connect",
          cause: reason,
          reason,
        };
      }
    },
  });

  expect(attempts).toBe(5);
  expect(sleeps).toEqual([2_000, 1_000, 2_000, 1_000]);
  expect(
    logs.some((line) =>
      line.includes("SASL authentication failed for [REDACTED] (SQLSTATE: 08P01)"),
    ),
  ).toBe(true);
  expect(logs.every((line) => !line.includes("super-secret-password"))).toBe(true);
});

test("waitForPreviewBranchConnection fails fast on non-retryable errors and redacts password", async () => {
  let attempts = 0;

  await expect(
    waitForPreviewBranchConnection(sampleCreds, {
      connectPollIntervalMs: 100,
      connectPollMaxAttempts: 5,
      sleepImpl: async () => {},
      log: () => {},
      probeConnection: async () => {
        attempts += 1;
        throw new Error("TLS certificate mismatch for super-secret-password");
      },
    }),
  ).rejects.toThrow("TLS certificate mismatch for [REDACTED]");

  expect(attempts).toBe(1);
});

test("waitForPreviewBranchConnection throws after exhausting SASL retry budget", async () => {
  let attempts = 0;
  const sleeps: number[] = [];

  await expect(
    waitForPreviewBranchConnection(sampleCreds, {
      connectPollIntervalMs: 500,
      connectPollMaxAttempts: 3,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
      probeConnection: async () => {
        attempts += 1;
        throw Object.assign(new Error("SASL authentication failed"), { code: "08P01" });
      },
    }),
  ).rejects.toThrow("did not accept credentials after 3 attempts");

  expect(attempts).toBe(3);
  expect(sleeps).toEqual([500, 500]);
});

test("waitForPreviewBranchConnection retries a hanging probe after connectProbeTimeoutMs", async () => {
  let attempts = 0;
  const logs: string[] = [];

  await waitForPreviewBranchConnection(sampleCreds, {
    connectPollIntervalMs: 1,
    connectPollMaxAttempts: 5,
    connectRequiredSuccesses: 2,
    connectProbeTimeoutMs: 25,
    sleepImpl: async () => {},
    log: (message) => {
      logs.push(message);
    },
    probeConnection: async () => {
      attempts += 1;

      if (attempts === 1) {
        // Simulates a SELECT 1 query hanging after auth completes.
        await new Promise<void>(() => {});
      }
    },
  });

  expect(attempts).toBe(3);
  expect(logs.some((line) => line.includes("timed out after 25ms"))).toBe(true);
});

test("waitForPreviewBranchConnection retries transient 53300 and ENOTFOUND pooler errors", async () => {
  let attempts = 0;

  await waitForPreviewBranchConnection(sampleCreds, {
    connectPollIntervalMs: 1,
    connectPollMaxAttempts: 6,
    connectRequiredSuccesses: 2,
    sleepImpl: async () => {},
    log: () => {},
    probeConnection: async () => {
      attempts += 1;

      if (attempts === 1) {
        throw Object.assign(new Error("remaining connection slots are reserved"), {
          code: "53300",
        });
      }

      if (attempts === 2) {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND us-east-1.pg.psdb.cloud"), {
          code: "ENOTFOUND",
        });
      }
    },
  });

  expect(attempts).toBe(4);
});
