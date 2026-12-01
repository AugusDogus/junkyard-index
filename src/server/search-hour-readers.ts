import { z } from "zod/v4";
import type { env } from "~/env";
import { FIRST_SEARCH_WINDOW } from "~/lib/search-observation-period";
import { shadowCheckpointQuery } from "./search-hour-checkpoint";
import { privateStageObjects } from "./search-hour-blob";
import { projectStore, type HourEval } from "./search-hour-store";
import { boundedText } from "./search-hour-transfer";
import type { ProjectReaders } from "./search-hour-capture";

type SourceEnv = Pick<
  typeof env,
  | "BLOB_READ_WRITE_TOKEN"
  | "UPSTASH_REDIS_REST_URL"
  | "UPSTASH_REDIS_REST_TOKEN"
  | "NEXT_PUBLIC_ALGOLIA_APP_ID"
  | "ALGOLIA_WRITE_API_KEY"
  | "TURSO_DATABASE_URL"
  | "TURSO_AUTH_TOKEN"
>;
type Fetch = (url: URL | string, options: RequestInit) => Promise<Response>;

const bucketScript = `if redis.call('LLEN',KEYS[1])>64 or redis.call('HLEN',KEYS[2])>tonumber(ARGV[1]) then return 'invalid' end
return {redis.call('LRANGE',KEYS[1],0,63),redis.call('HGETALL',KEYS[2])}`;
const list = z.tuple([
  z.array(z.string()).max(64),
  z.array(z.union([z.string(), z.number()])).max(10),
]);
const cursor = z.tuple([
  z.object({ baton: z.string().nullable() }),
  z.object({ type: z.literal("step_begin"), step: z.literal(0) }),
  z.object({
    type: z.literal("row"),
    row: z.tuple([z.object({ type: z.literal("text"), value: z.string() })]),
  }),
  z.object({ type: z.literal("step_end"), affected_row_count: z.literal(0) }),
]);

export function searchHourConnection(
  token: string,
  config: SourceEnv,
  request: Fetch = fetch,
) {
  async function read(url: URL | string, options: RequestInit, bytes: number) {
    const res = await request(url, {
      ...options,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Error("Project evidence read failed");
    }
    return boundedText(res.body, bytes);
  }
  const evaluate: HourEval = async (script, keys, args) => {
    const origin = config.UPSTASH_REDIS_REST_URL;
    if (!/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/u.test(origin))
      throw Error("Invalid Redis project endpoint");
    const content = await read(
      origin,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + config.UPSTASH_REDIS_REST_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify(["EVAL", script, keys.length, ...keys, ...args]),
      },
      2 * 1024 * 1024,
    );
    return z.object({ result: z.json() }).parse(JSON.parse(content)).result;
  };
  const readers: ProjectReaders = {
    now: Date.now,
    bucket: async (kind, index, windowStart = FIRST_SEARCH_WINDOW) => {
      const prefix =
        "junkyard-index:rewrite:" +
        (kind === "buyer" ? "buyer-shadow" : "server-search") +
        ":v1:{" +
        windowStart +
        ":" +
        index +
        "}";
      const raw = list.parse(
        await evaluate(
          bucketScript,
          [prefix + ":records", prefix + ":counts"],
          [kind === "buyer" ? 5 : 2],
        ),
      );
      const keys = raw[1].filter((_, i) => i % 2 === 0);
      if (
        raw[1].length % 2 ||
        keys.length !== new Set(keys).size ||
        raw[1].some(
          (v, i) =>
            i % 2 === 1 &&
            (!/^\d{1,15}$/u.test(String(v)) ||
              !Number.isSafeInteger(Number(v))),
        )
      )
        throw Error("Invalid stored counters");
      return raw;
    },
    logPage: async (offset) => {
      const app = config.NEXT_PUBLIC_ALGOLIA_APP_ID;
      if (!/^[a-z0-9]+$/iu.test(app) || ![0, 1000, 2000].includes(offset))
        throw Error("Invalid Algolia project pagination");
      const text = await read(
        "https://" +
          app +
          ".algolia.net/1/logs?type=query&length=1000&offset=" +
          offset,
        {
          method: "GET",
          headers: {
            "x-algolia-application-id": app,
            "x-algolia-api-key": config.ALGOLIA_WRITE_API_KEY,
          },
        },
        16 * 1024 * 1024,
      );
      return JSON.parse(text);
    },
    checkpoint: async () => {
      const endpoint = new URL(
        config.TURSO_DATABASE_URL.replace(/^libsql:/u, "https:"),
      );
      if (
        endpoint.protocol !== "https:" ||
        !endpoint.hostname.endsWith(".turso.io") ||
        endpoint.port ||
        endpoint.username ||
        endpoint.password
      )
        throw Error("Invalid Turso project endpoint");
      const text = await read(
        new URL("/v3/cursor", endpoint),
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + config.TURSO_AUTH_TOKEN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            batch: {
              steps: [
                { stmt: { sql: shadowCheckpointQuery, want_rows: true } },
              ],
            },
          }),
        },
        256 * 1024,
      );
      const frames = cursor.parse(
        text
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)),
      );
      return JSON.parse(frames[2].row[0].value);
    },
  };
  return {
    store: projectStore(
      evaluate,
      privateStageObjects(config.BLOB_READ_WRITE_TOKEN),
      token,
    ),
    readers,
  };
}

export async function connectSearchHour(token: string) {
  const { env } = await import("~/env");
  return searchHourConnection(token, env);
}
