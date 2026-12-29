import { PgConnection } from "@effect/sql-pg";
import { Duration, Effect, Option, Redacted, Schema } from "effect";

const DEFAULT_API_BASE = "https://api.planetscale.com/v1";
const DEFAULT_ORG = "whisp";
const DEFAULT_DATABASE = "junkyard-index-rewrite";
const DEFAULT_PARENT_BRANCH = "main";
const DEFAULT_CLUSTER_SIZE = "PS_5_AWS_ARM";
const OWNER_ROLE_NAME = "rewrite-migrations";
const FALLBACK_ROLE_NAME = "preview-runtime";
const PREVIEW_BRANCH_RE = /^pr-\d+$/u;
const POOLER_PORT = 6432;
const DEFAULT_CONNECT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_CONNECT_SETTLE_MS = 1_000;
const DEFAULT_CONNECT_POLL_MAX_ATTEMPTS = 30;
const DEFAULT_CONNECT_REQUIRED_SUCCESSES = 2;
const DEFAULT_CONNECT_PROBE_TIMEOUT_MS = 10_000;

const RETRYABLE_CONNECT_SQLSTATES = new Set([
  "08P01",
  "28P01",
  "28000",
  "53300",
  "57P03",
  "08001",
  "08006",
]);

const RETRYABLE_CONNECT_MESSAGE =
  /SASL authentication failed|password authentication failed|authentication failed|too many connections|cannot connect now|connection (?:refused|reset|closed|timed out)|timed out|timeout|socket error|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/iu;

const ErrorLeaf = Schema.Struct({
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});

const ConnectErrorFields = Schema.Struct({
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  reason: Schema.optional(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      code: Schema.optional(Schema.String),
      cause: Schema.optional(ErrorLeaf),
    }),
  ),
  cause: Schema.optional(ErrorLeaf),
});

const BranchResponse = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  ready: Schema.Boolean,
  state: Schema.String,
  production: Schema.optional(Schema.Boolean),
});

const BackupListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      state: Schema.String,
      created_at: Schema.NonEmptyString,
    }),
  ),
});

const RoleListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
    }),
  ),
});

const RoleCredentialsResponse = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  username: Schema.NonEmptyString,
  password: Schema.NonEmptyString,
  access_host_url: Schema.NonEmptyString,
  database_url: Schema.optional(Schema.NullOr(Schema.String)),
});

export interface PreviewBranchCredentials {
  readonly branch: string;
  readonly created: boolean;
  readonly host: string;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly migrationUrl: string;
}

export interface PreviewBranchOptions {
  readonly apiBase?: string | undefined;
  readonly org?: string | undefined;
  readonly database?: string | undefined;
  readonly parentBranch?: string | undefined;
  readonly clusterSize?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly rolePollIntervalMs?: number | undefined;
  readonly rolePollMaxAttempts?: number | undefined;
  readonly connectPollIntervalMs?: number | undefined;
  readonly connectPollMaxAttempts?: number | undefined;
  readonly connectRequiredSuccesses?: number | undefined;
  readonly connectProbeTimeoutMs?: number | undefined;
  readonly maxWaitMs?: number | undefined;
  readonly fetchImpl?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly probeConnection?: ((creds: PreviewBranchCredentials) => Promise<void>) | undefined;
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  readonly log?: ((message: string) => void) | undefined;
}

async function defaultProbeConnection(
  creds: PreviewBranchCredentials,
  probeTimeoutMs: number,
): Promise<void> {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* PgConnection.make({
          host: creds.host,
          port: POOLER_PORT,
          database: creds.database,
          username: creds.user,
          password: Redacted.make(creds.password),
          ssl: { rejectUnauthorized: true },
          connectTimeout: Duration.millis(probeTimeoutMs),
        });

        yield* connection.query("SELECT 1", undefined, false);
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(probeTimeoutMs),
        orElse: () => Effect.fail(new Error(`Pooler probe timed out after ${probeTimeoutMs}ms`)),
      }),
    ),
  );
}

async function runProbeWithTimeout(probe: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const attempt = probe();

  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Pooler probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    await Promise.race([attempt, timeout]);
  } catch (error) {
    void attempt.catch(() => {});
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function summarizeConnectError(
  fields: Option.Option<typeof ConnectErrorFields.Type>,
  fallback: string,
  secret: string,
) {
  const messages: string[] = [];
  const codes: string[] = [];

  if (Option.isSome(fields)) {
    const top = fields.value;

    for (const candidate of [top, top.cause, top.reason, top.reason?.cause]) {
      if (!candidate) continue;

      if (candidate.code) codes.push(candidate.code);

      if (candidate.message) messages.push(candidate.message);
    }
  }

  const baseMessage = messages[messages.length - 1] ?? fallback;
  const code = codes[codes.length - 1];

  const rawSummary =
    code !== undefined && !baseMessage.includes(code)
      ? `${baseMessage} (SQLSTATE: ${code})`
      : baseMessage;

  const encodedSecret = secret.length > 0 ? encodeURIComponent(secret) : "";

  const summary =
    secret.length > 0
      ? rawSummary.replaceAll(secret, "[REDACTED]").replaceAll(encodedSecret, "[REDACTED]")
      : rawSummary;

  const retryable =
    codes.some((entry) => RETRYABLE_CONNECT_SQLSTATES.has(entry)) ||
    messages.some((message) => RETRYABLE_CONNECT_MESSAGE.test(message)) ||
    RETRYABLE_CONNECT_MESSAGE.test(fallback);

  return { summary, retryable };
}

export async function waitForPreviewBranchConnection(
  creds: PreviewBranchCredentials,
  options: Pick<
    PreviewBranchOptions,
    | "connectPollIntervalMs"
    | "connectPollMaxAttempts"
    | "connectRequiredSuccesses"
    | "connectProbeTimeoutMs"
    | "probeConnection"
    | "sleepImpl"
    | "log"
  > = {},
): Promise<void> {
  const pollIntervalMs = options.connectPollIntervalMs ?? DEFAULT_CONNECT_POLL_INTERVAL_MS;
  const settleIntervalMs = Math.min(pollIntervalMs, DEFAULT_CONNECT_SETTLE_MS);
  const maxAttempts = options.connectPollMaxAttempts ?? DEFAULT_CONNECT_POLL_MAX_ATTEMPTS;
  const probeTimeoutMs = options.connectProbeTimeoutMs ?? DEFAULT_CONNECT_PROBE_TIMEOUT_MS;

  const requiredSuccesses = Math.max(
    1,
    options.connectRequiredSuccesses ?? DEFAULT_CONNECT_REQUIRED_SUCCESSES,
  );

  const probeConnection =
    options.probeConnection ??
    ((target: PreviewBranchCredentials) => defaultProbeConnection(target, probeTimeoutMs));

  const sleepImpl =
    options.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));

  // PlanetScale propagates newly created or password-reset roles to PgBouncer (port 6432)
  // asynchronously after branch ready/demote; require consecutive pooler connections so
  // Hyperdrive and Alchemy do not fail mid-deploy with SASL 08P01.
  let consecutiveSuccesses = 0;
  let lastSummary = "no response";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await runProbeWithTimeout(() => probeConnection(creds), probeTimeoutMs);
      consecutiveSuccesses += 1;

      if (consecutiveSuccesses >= requiredSuccesses) {
        if (attempt > requiredSuccesses) {
          log(
            `PlanetScale branch ${creds.branch} pooler (${creds.host}:${POOLER_PORT}) ready after ${attempt} attempts.`,
          );
        }

        return;
      }

      if (attempt < maxAttempts && settleIntervalMs > 0) {
        await sleepImpl(settleIntervalMs);
      }
    } catch (error) {
      consecutiveSuccesses = 0;

      const { summary, retryable } = summarizeConnectError(
        Schema.decodeUnknownOption(ConnectErrorFields)(error),
        String(error),
        creds.password,
      );

      lastSummary = summary;

      if (!retryable) {
        throw new Error(
          `Preview branch ${creds.branch} pooler (${creds.host}:${POOLER_PORT}) connection failed: ${summary}`,
        );
      }

      log(
        `Waiting for PlanetScale branch ${creds.branch} pooler auth (attempt ${attempt}/${maxAttempts}: ${summary})...`,
      );

      if (attempt < maxAttempts && pollIntervalMs > 0) {
        await sleepImpl(pollIntervalMs);
      }
    }
  }

  throw new Error(
    `Preview branch ${creds.branch} pooler (${creds.host}:${POOLER_PORT}) did not accept credentials after ${maxAttempts} attempts (last error: ${lastSummary}).`,
  );
}

function assertPreviewBranchName(branch: string): void {
  if (!PREVIEW_BRANCH_RE.test(branch)) {
    throw new Error(`Refusing non-preview PlanetScale branch name: ${branch}`);
  }
}

function parseDatabaseName(databaseUrl: string | null | undefined): string {
  if (!databaseUrl) return "postgres";

  const parsed = URL.parse(databaseUrl);
  const path = parsed?.pathname.replace(/^\/+/u, "");

  return path && path.length > 0 ? path : "postgres";
}

async function readErrorBody(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");

  return text.trim().slice(0, 400);
}

export async function ensurePreviewBranch(
  token: string,
  branch: string,
  options: PreviewBranchOptions = {},
): Promise<PreviewBranchCredentials> {
  assertPreviewBranchName(branch);

  if (!token.includes(":")) {
    throw new Error("PLANETSCALE_PREVIEW_TOKEN must be formatted as '<token_id>:<token>'.");
  }

  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const org = options.org ?? DEFAULT_ORG;
  const database = options.database ?? DEFAULT_DATABASE;
  const parentBranch = options.parentBranch ?? DEFAULT_PARENT_BRANCH;
  const clusterSize = options.clusterSize ?? DEFAULT_CLUSTER_SIZE;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const rolePollIntervalMs = options.rolePollIntervalMs ?? 1_000;
  const rolePollMaxAttempts = options.rolePollMaxAttempts ?? 30;
  const maxWaitMs = options.maxWaitMs ?? 12 * 60_000;

  const fetchImpl =
    options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));

  const sleepImpl =
    options.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));

  const dbBase = `${apiBase}/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}`;
  const branchUrl = `${dbBase}/branches/${encodeURIComponent(branch)}`;

  const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("authorization", token);
    headers.set("accept", "application/json");

    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    return fetchImpl(url, { ...init, headers });
  };

  let created = false;
  let branchState: typeof BranchResponse.Type | null = null;

  const existingRes = await request(branchUrl);

  if (existingRes.status === 200) {
    branchState = Schema.decodeUnknownSync(BranchResponse)(await existingRes.json());
    log(
      `Reusing existing PlanetScale branch ${branch} (state=${branchState.state}, ready=${String(branchState.ready)})`,
    );
  } else if (existingRes.status === 404) {
    const backupsRes = await request(
      `${dbBase}/branches/${encodeURIComponent(parentBranch)}/backups?per_page=20`,
    );

    if (!backupsRes.ok) {
      throw new Error(
        `Failed to list backups on ${parentBranch}: HTTP ${backupsRes.status} ${await readErrorBody(backupsRes)}`,
      );
    }

    const backups = Schema.decodeUnknownSync(BackupListResponse)(await backupsRes.json());

    const latest = backups.data
      .filter((backup) => backup.state === "success")
      .toSorted((a, b) => b.created_at.localeCompare(a.created_at))[0];

    if (!latest) {
      throw new Error(`No successful PlanetScale backup found on ${parentBranch}.`);
    }

    log(
      `Creating PlanetScale branch ${branch} (${clusterSize}, single-node) from ${parentBranch} backup ${latest.id} (${latest.created_at})`,
    );

    const createRes = await request(`${dbBase}/branches`, {
      method: "POST",
      body: JSON.stringify({
        name: branch,
        parent_branch: parentBranch,
        backup_id: latest.id,
        cluster_size: clusterSize,
        replicas: 0,
      }),
    });

    if (!createRes.ok) {
      throw new Error(
        `Failed to create PlanetScale branch ${branch}: HTTP ${createRes.status} ${await readErrorBody(createRes)}`,
      );
    }

    branchState = Schema.decodeUnknownSync(BranchResponse)(await createRes.json());
    created = true;
  } else {
    throw new Error(
      `Failed to inspect PlanetScale branch ${branch}: HTTP ${existingRes.status} ${await readErrorBody(existingRes)}`,
    );
  }

  const deadline = Date.now() + maxWaitMs;

  while (!branchState.ready) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for PlanetScale branch ${branch} to become ready (last state=${branchState.state}).`,
      );
    }

    log(`Waiting for PlanetScale branch ${branch} (state=${branchState.state})...`);
    await sleepImpl(pollIntervalMs);

    const pollRes = await request(branchUrl);

    if (!pollRes.ok) {
      throw new Error(
        `Failed to poll PlanetScale branch ${branch}: HTTP ${pollRes.status} ${await readErrorBody(pollRes)}`,
      );
    }

    branchState = Schema.decodeUnknownSync(BranchResponse)(await pollRes.json());
  }

  log(`PlanetScale branch ${branch} is ready (id=${branchState.id}).`);

  if (branchState.production) {
    log(`Demoting restored preview branch ${branch} from production to development...`);

    const demoteRes = await request(`${branchUrl}/demote`, { method: "POST" });

    if (!demoteRes.ok) {
      throw new Error(
        `Failed to demote PlanetScale branch ${branch}: HTTP ${demoteRes.status} ${await readErrorBody(demoteRes)}`,
      );
    }

    branchState = Schema.decodeUnknownSync(BranchResponse)(await demoteRes.json());
  }

  // PlanetScale imports cloned Postgres roles asynchronously ~1s after the
  // branch flips to ready=true; poll briefly so we reset the schema-owning
  // rewrite-migrations role instead of creating an unprivileged role.
  let rolesData: readonly { readonly id: string; readonly name: string }[] = [];
  let ownerRole: { readonly id: string; readonly name: string } | undefined;

  for (let attempt = 1; attempt <= rolePollMaxAttempts; attempt += 1) {
    const rolesRes = await request(`${branchUrl}/roles`);

    if (!rolesRes.ok) {
      throw new Error(
        `Failed to list roles on ${branch}: HTTP ${rolesRes.status} ${await readErrorBody(rolesRes)}`,
      );
    }

    rolesData = Schema.decodeUnknownSync(RoleListResponse)(await rolesRes.json()).data;
    ownerRole = rolesData.find((role) => role.name === OWNER_ROLE_NAME);

    if (ownerRole) break;

    if (attempt < rolePollMaxAttempts) {
      if (attempt === 1) {
        log(`Waiting for cloned ${OWNER_ROLE_NAME} role to appear on ${branch}...`);
      }

      await sleepImpl(rolePollIntervalMs);
    }
  }

  const existingRole = ownerRole ?? rolesData.find((role) => role.name === FALLBACK_ROLE_NAME);

  const credsRes = existingRole
    ? await request(`${branchUrl}/roles/${encodeURIComponent(existingRole.id)}/reset`, {
        method: "POST",
      })
    : await request(`${branchUrl}/roles`, {
        method: "POST",
        body: JSON.stringify({
          name: FALLBACK_ROLE_NAME,
          inherited_roles: ["postgres"],
        }),
      });

  if (!credsRes.ok) {
    throw new Error(
      `Failed to provision Postgres role on ${branch}: HTTP ${credsRes.status} ${await readErrorBody(credsRes)}`,
    );
  }

  const creds = Schema.decodeUnknownSync(RoleCredentialsResponse)(await credsRes.json());
  const dbName = parseDatabaseName(creds.database_url);

  const migrationUrl = `postgresql://${encodeURIComponent(creds.username)}:${encodeURIComponent(creds.password)}@${creds.access_host_url}:5432/${encodeURIComponent(dbName)}?sslmode=verify-full`;

  const result: PreviewBranchCredentials = {
    branch,
    created,
    host: creds.access_host_url,
    database: dbName,
    user: creds.username,
    password: creds.password,
    migrationUrl,
  };

  await waitForPreviewBranchConnection(result, options);

  return result;
}

export async function deletePreviewBranch(
  token: string,
  branch: string,
  options: Pick<PreviewBranchOptions, "apiBase" | "org" | "database" | "fetchImpl" | "log"> = {},
): Promise<void> {
  assertPreviewBranchName(branch);

  if (!token.includes(":")) {
    throw new Error("PLANETSCALE_PREVIEW_TOKEN must be formatted as '<token_id>:<token>'.");
  }

  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const org = options.org ?? DEFAULT_ORG;
  const database = options.database ?? DEFAULT_DATABASE;

  const fetchImpl =
    options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));

  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));

  const url = `${apiBase}/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}/branches/${encodeURIComponent(branch)}`;

  const res = await fetchImpl(url, {
    method: "DELETE",
    headers: {
      authorization: token,
      accept: "application/json",
    },
  });

  if (res.status === 404) {
    log(`PlanetScale branch ${branch} already deleted.`);

    return;
  }

  if (!res.ok) {
    throw new Error(
      `Failed to delete PlanetScale branch ${branch}: HTTP ${res.status} ${await readErrorBody(res)}`,
    );
  }

  log(`Deleted PlanetScale branch ${branch}.`);
}
