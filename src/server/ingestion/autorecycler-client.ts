import {
  isTransientOriginStatus,
  singleTransientResend,
} from "./transient-status";
import { fetchCrawlDocument } from "./crawl-traffic";
import {
  AUTORECYCLER_BUBBLE_APP_NAME,
  encryptBubbleObfuscatedBody,
} from "./autorecycler-bubble-obfuscate";
import msearchTemplate from "./fixtures/msearch-inventory-page-template.json";

export const AUTORECYCLER_ORIGIN = "https://app.autorecycler.io";

const MGET_PATH = "/elasticsearch/mget";
const MSSEARCH_PATH = "/elasticsearch/msearch";
const FETCH_TIMEOUT_MS = 45_000;
const MAX_RETRIES = 4;
const RETRY_BASE_MS = 400;

export type AutorecyclerMgetInner = {
  appname: string;
  app_version: string;
  ids: string[];
};

export type AutorecyclerMsearchInner = {
  appname: string;
  app_version: string;
  searches: Array<Record<string, unknown>>;
};

export type AutorecyclerMsearchHit = {
  _id?: string;
  _source?: Record<string, unknown>;
};

export type AutorecyclerMsearchResponse = {
  responses?: Array<{
    hits?: { hits?: AutorecyclerMsearchHit[]; total?: number | string };
    at_end?: boolean;
  }>;
};

export type AutorecyclerMgetDoc = {
  _id?: string;
  _type?: string;
  _source?: Record<string, unknown>;
  found?: boolean;
};

export type AutorecyclerMgetResponse = {
  docs?: AutorecyclerMgetDoc[];
};

export type AutorecyclerInitDataRow = {
  type?: string;
  data?: Record<string, unknown>;
};

export function getGlobalMsearchTemplate(): AutorecyclerMsearchInner {
  return structuredClone(msearchTemplate) as AutorecyclerMsearchInner;
}

/** Template without per-org constraint (global inventory index). */
export function buildGlobalMsearchBody(
  from: number,
  pageSize: number,
): AutorecyclerMsearchInner {
  const inner = getGlobalMsearchTemplate();
  const search = inner.searches[0] as {
    constraints?: Array<{ key?: string }>;
    from?: number;
    n?: number;
  };
  if (!search?.constraints) {
    throw new Error("autorecycler: msearch template missing constraints");
  }
  search.constraints = search.constraints.filter(
    (c) => c.key !== "organization_custom_organization",
  );
  search.from = from;
  search.n = pageSize;
  return inner;
}

/** Always query from zero so the provider's 50,000-row offset ceiling is never reached. */
export function buildInventoryMsearchBody(
  beforeId: string | null,
  pageSize: number,
): AutorecyclerMsearchInner {
  const inner = buildGlobalMsearchBody(0, pageSize);
  const search = inner.searches[0];
  if (!search || !Array.isArray(search.constraints)) {
    throw new Error("autorecycler: msearch template missing constraints");
  }
  search.sorts_list = [{ sort_field: "_id", descending: true }];
  if (beforeId !== null)
    search.constraints.push({
      key: "_id",
      value: beforeId,
      constraint_type: "less than",
    });
  return inner;
}

export function buildWebsiteLookupMsearchBody(
  orgLookup: string,
): AutorecyclerMsearchInner {
  const inner = getGlobalMsearchTemplate();
  const search = inner.searches[0] as {
    type?: string;
    constraints?: Array<Record<string, unknown>>;
    sorts_list?: Array<Record<string, unknown>>;
    from?: number;
    n?: number;
  };
  if (!search?.constraints) {
    throw new Error("autorecycler: msearch template missing constraints");
  }

  search.type = "custom.website";
  search.constraints = [
    {
      key: "organization_custom_organization",
      value: [orgLookup],
      constraint_type: "in",
    },
  ];
  search.sorts_list = [];
  search.from = 0;
  search.n = 1;
  return inner;
}

export function buildMgetBody(ids: string[]): AutorecyclerMgetInner {
  return {
    appname: AUTORECYCLER_BUBBLE_APP_NAME,
    app_version: "live",
    ids,
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || isTransientOriginStatus(status);
}

/** HTTP failure that must not trigger exponential backoff (e.g. 4xx other than rate limits). */
export class AutorecyclerNonRetryableHttpError extends Error {
  override readonly name = "AutorecyclerNonRetryableHttpError";
  readonly nonRetryable = true as const;
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function isNonRetryableHttpClientError(
  e: unknown,
): e is AutorecyclerNonRetryableHttpError {
  return e instanceof AutorecyclerNonRetryableHttpError;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  yard?: string,
): Promise<Response> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchCrawlDocument(
      url,
      { ...init, signal: controller.signal },
      yard,
    );
  } finally {
    clearTimeout(t);
  }
}

async function postAutorecyclerElasticsearch(
  path: string,
  innerBody: unknown,
  yard?: string,
): Promise<unknown> {
  const encrypted = encryptBubbleObfuscatedBody(
    innerBody,
    AUTORECYCLER_BUBBLE_APP_NAME,
    {
      timestampMs: Date.now(),
    },
  );
  const url = `${AUTORECYCLER_ORIGIN}${path}`;
  let lastError: unknown;

  const mayResend = singleTransientResend();
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: AUTORECYCLER_ORIGIN,
            Referer: `${AUTORECYCLER_ORIGIN}/buy`,
          },
          body: JSON.stringify(encrypted),
        },
        FETCH_TIMEOUT_MS,
        yard,
      );

      const retryable = isRetryableStatus(res.status) && mayResend(res.status);
      if (retryable && attempt < MAX_RETRIES - 1) {
        await new Promise((r) => setTimeout(r, RETRY_BASE_MS * 2 ** attempt));
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        const endpoint = path.split("/").pop() ?? "request";
        const msg = `${endpoint} HTTP ${res.status}: ${text.slice(0, 500)}`;
        if (!retryable) {
          throw new AutorecyclerNonRetryableHttpError(msg, res.status);
        }
        throw new Error(msg);
      }

      return await res.json();
    } catch (e) {
      if (isNonRetryableHttpClientError(e)) {
        throw e;
      }
      lastError = e;
      if (attempt < MAX_RETRIES - 1) {
        await new Promise((r) => setTimeout(r, RETRY_BASE_MS * 2 ** attempt));
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function postAutorecyclerElasticsearchMsearch(
  innerBody: AutorecyclerMsearchInner,
  yard?: string,
): Promise<AutorecyclerMsearchResponse> {
  return (await postAutorecyclerElasticsearch(
    MSSEARCH_PATH,
    innerBody,
    yard,
  )) as AutorecyclerMsearchResponse;
}

export async function postAutorecyclerElasticsearchMget(
  innerBody: AutorecyclerMgetInner,
  yard?: string,
): Promise<AutorecyclerMgetResponse> {
  return (await postAutorecyclerElasticsearch(
    MGET_PATH,
    innerBody,
    yard,
  )) as AutorecyclerMgetResponse;
}

export async function fetchAutorecyclerInitDataForUrl(
  pageUrl: string,
  yard?: string,
): Promise<AutorecyclerInitDataRow[]> {
  const location = encodeURIComponent(pageUrl);
  const url = `${AUTORECYCLER_ORIGIN}/api/1.1/init/data?location=${location}`;

  const mayResend = singleTransientResend();
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const res = await fetchWithTimeout(
        url,
        { headers: { Accept: "application/json" } },
        FETCH_TIMEOUT_MS,
        yard,
      );
      const retryable = isRetryableStatus(res.status) && mayResend(res.status);
      if (retryable && attempt < MAX_RETRIES - 1) {
        await new Promise((r) => setTimeout(r, RETRY_BASE_MS * 2 ** attempt));
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        const msg = `init/data HTTP ${res.status}: ${text.slice(0, 400)}`;
        if (!retryable) {
          throw new AutorecyclerNonRetryableHttpError(msg, res.status);
        }
        throw new Error(msg);
      }
      return (await res.json()) as AutorecyclerInitDataRow[];
    } catch (e) {
      if (isNonRetryableHttpClientError(e)) {
        throw e;
      }
      if (attempt === MAX_RETRIES - 1) {
        throw e instanceof Error ? e : new Error(String(e));
      }
      await new Promise((r) => setTimeout(r, RETRY_BASE_MS * 2 ** attempt));
    }
  }

  return [];
}

export async function fetchAutorecyclerDetailsInitData(
  inventoryId: string,
  yard?: string,
) {
  return fetchAutorecyclerInitDataForUrl(
    `${AUTORECYCLER_ORIGIN}/details/${inventoryId}`,
    yard,
  );
}
