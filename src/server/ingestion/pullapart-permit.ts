import { z } from "zod";
import { API_ENDPOINTS } from "~/lib/constants";
import {
  configuredCrawlBudget,
  type CrawlBudget,
  type CrawlDocumentAttempt,
} from "./crawl-permit";
import type { fetchCrawlDocument } from "./crawl-traffic";
import { readBoundedResponseText } from "./ipullupull-response-text";
import {
  permittedCrawlDocument,
  type CrawlDocumentResponse,
} from "./permitted-yard-get";

export function configuredPullapartBudget() {
  const flag = process.env.PULLAPART_SHARED_BUDGET;
  if (flag === undefined || flag === "false") return null;
  if (flag !== "true")
    throw new Error(
      "PULLAPART_SHARED_BUDGET must be true or false before Pull-A-Part can dispatch.",
    );
  const budget = configuredCrawlBudget();
  if (!budget)
    throw new Error(
      "Pull-A-Part shared admission requires the configured CrawlBudget origin and Vercel key.",
    );
  return budget;
}

const locations =
  API_ENDPOINTS.PULLAPART_EXTERNAL_INTERCHANGE_BASE +
  "/interchange/GetLocations";
const inventory = API_ENDPOINTS.PULLAPART_INVENTORY_BASE;
const id = z.number().int().positive().safe();
const query = z
  .object({
    Locations: z.tuple([id]),
    MakeID: id,
    Models: z.tuple([]),
    Years: z.tuple([]),
  })
  .strict();

type PullapartLocator =
  | { kind: "locations" }
  | { kind: "geo"; zip: string }
  | { kind: "makes"; locationId: number }
  | { kind: "search"; locationId: number; makeId: number }
  | {
      kind: "detail" | "image";
      locationId: number;
      ticketId: number;
      lineId: number;
    };

export function pullapartRouteFor(
  url: string,
  init: RequestInit,
  yard?: string,
): { attempt: CrawlDocumentAttempt; locator: PullapartLocator } {
  const refuse = () =>
    new Error(
      "Pull-A-Part permit requires a canonical public read bound to its publishing yard and exact request bytes.",
    );
  const method = init.method ?? "GET";
  const get =
    method === "GET" && (init.body === undefined || init.body === null);
  if (
    get &&
    yard === undefined &&
    (url === locations ||
      /^https:\/\/api\.zippopotam\.us\/us\/\d{5}$/u.test(url))
  ) {
    return {
      locator:
        url === locations
          ? { kind: "locations" }
          : { kind: "geo", zip: url.slice(-5) },
      attempt: {
        source: "pullapart",
        destination: { kind: "discovery", method: "GET", url },
        wire: { method: "GET" },
      },
    };
  }
  if (!yard || !/^[1-9]\d*$/u.test(yard) || !Number.isSafeInteger(Number(yard)))
    throw refuse();
  const destination = { kind: "inventory" as const, localYard: yard, url };
  if (
    method === "POST" &&
    url === inventory + "/Vehicle/Search" &&
    typeof init.body === "string"
  ) {
    const parsed = query.safeParse(JSON.parse(init.body));
    if (
      !parsed.success ||
      String(parsed.data.Locations[0]) !== yard ||
      JSON.stringify(parsed.data) !== init.body
    )
      throw refuse();
    return {
      locator: {
        kind: "search",
        locationId: Number(yard),
        makeId: parsed.data.MakeID,
      },
      attempt: {
        source: "pullapart",
        destination,
        wire: { method: "POST", body: init.body },
      },
    };
  }
  if (!get) throw refuse();
  const parsed = URL.parse(url);
  if (!parsed) throw refuse();
  const ticket = (text: string | null): text is string =>
    text !== null &&
    /^[1-9]\d*$/u.test(text) &&
    Number.isSafeInteger(Number(text));
  if (url === inventory + "/Make/OnYard?locations=" + yard)
    return {
      locator: { kind: "makes", locationId: Number(yard) },
      attempt: { source: "pullapart", destination, wire: { method: "GET" } },
    };
  const parts = parsed.pathname.split("/");
  const ticketId = parts[3] ?? null,
    lineId = parts[4] ?? null;
  const imageTicket = parsed.searchParams.get("ticketID"),
    imageLine = parsed.searchParams.get("lineID");
  const detail =
    ticket(ticketId) &&
    ticket(lineId) &&
    url === `${inventory}/VehicleExtendedInfo/${yard}/${ticketId}/${lineId}`;
  const image =
    ticket(imageTicket) &&
    ticket(imageLine) &&
    url ===
      `https://imageservice.pullapart.com/img/retrieveimage/?locID=${yard}&ticketID=${imageTicket}&lineID=${imageLine}&programID=35&imageIndex=1`;
  if (!detail && !image) throw refuse();
  return {
    locator: {
      kind: detail ? "detail" : "image",
      locationId: Number(yard),
      ticketId: Number(detail ? ticketId : imageTicket),
      lineId: Number(detail ? lineId : imageLine),
    },
    attempt: { source: "pullapart", destination, wire: { method: "GET" } },
  };
}

export function pullapartAttemptFor(
  url: string,
  init: RequestInit,
  yard?: string,
) {
  return pullapartRouteFor(url, init, yard).attempt;
}

// A normal 404 from image or detail is valid no-data. Other HTTP errors stay with
// the existing provider retry policy even when their error bodies cannot be read.
const statusIsFailure = (status: number) => status >= 400 && status !== 404;

async function buffered(
  response: CrawlDocumentResponse,
  url: string,
  signal: AbortSignal,
  markChallenge: () => void,
) {
  if (
    response.redirected ||
    (response.url && response.url !== url) ||
    (response.status >= 300 && response.status < 400) ||
    response.headers.has("content-range")
  ) {
    await response.body?.cancel();
    throw new Error(
      "Pull-A-Part permit received a redirect or partial response. Reconcile its destination before retrying.",
    );
  }
  let body = "";
  try {
    if (response.body)
      body = await readBoundedResponseText(
        response,
        "Pull-A-Part document",
        signal,
        8 * 1024 * 1024,
      );
  } catch (cause) {
    if (signal.aborted || !statusIsFailure(response.status)) throw cause;
    // The existing retry policy acts on the received HTTP status and Retry-After header.
  }
  const isHtml =
    response.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("text/html") || /^\s*</u.test(body);
  if (
    response.headers.get("cf-mitigated")?.toLowerCase() === "challenge" ||
    (isHtml &&
      /\/cdn-cgi\/challenge-platform\/|cf-chl-|<title[^>]*>\s*(?:just a moment|access denied|attention required)/iu.test(
        body,
      ))
  ) {
    markChallenge();
    if (!statusIsFailure(response.status))
      throw new Error(
        "Pull-A-Part returned a challenge; the shared cooldown applies.",
      );
  }
  return new Response([204, 205, 304].includes(response.status) ? null : body, {
    status: response.status,
    headers: response.headers,
  });
}

export function pullapartDispatch(
  budget: CrawlBudget,
  permitted: typeof permittedCrawlDocument = permittedCrawlDocument,
): typeof fetchCrawlDocument {
  return async (url, init, yard) => {
    const attempt = pullapartAttemptFor(url, init, yard);
    if (!init.signal)
      throw new Error(
        "Pull-A-Part budgeted dispatch requires a request deadline.",
      );
    const signal = init.signal;
    return permitted(
      budget,
      attempt,
      Object.fromEntries(new Headers(init.headers)),
      signal,
      (response, observation) =>
        buffered(response, url, signal, observation.markChallenge),
    );
  };
}
