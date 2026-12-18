import { Schema } from "effect";

const DEFAULT_API_BASE = "https://api.planetscale.com/v1";
const DEFAULT_ORG = "whisp";
const DEFAULT_DATABASE = "junkyard-index-rewrite";
const DEFAULT_PARENT_BRANCH = "main";
const DEFAULT_CLUSTER_SIZE = "PS_5_AWS_ARM";
const OWNER_ROLE_NAME = "rewrite-migrations";
const FALLBACK_ROLE_NAME = "preview-runtime";
const PREVIEW_BRANCH_RE = /^pr-\d+$/u;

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
  readonly maxWaitMs?: number | undefined;
  readonly fetchImpl?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  readonly log?: ((message: string) => void) | undefined;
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

  return {
    branch,
    created,
    host: creds.access_host_url,
    database: dbName,
    user: creds.username,
    password: creds.password,
    migrationUrl,
  };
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
