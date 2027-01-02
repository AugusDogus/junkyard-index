import { Parser } from "htmlparser2";
import type { YardDefinition } from "./public.ts";

export type ContactField =
  | "address"
  | "city"
  | "state"
  | "postalCode"
  | "phone"
  | "email"
  | "mapUrl";

/**
 * Contact details a source saw for a yard. The engine compares them with the
 * yard's own metadata and reports a difference. They never stop the yard's cars.
 */
export type ContactObservation =
  | {
      readonly kind: "page";
      readonly yardCode: string;
      readonly html: string;
      readonly fields: readonly ContactField[];
    }
  | {
      readonly kind: "values";
      readonly yardCode: string;
      readonly values: Partial<Record<ContactField, string | null>>;
    };

interface ContactChange {
  readonly field: ContactField;
  readonly ours: string;
  readonly theirs: string;
}

export interface ContactFinding {
  readonly yardCode: string;
  readonly field: ContactField;
  /** Null when the site agrees with us. */
  readonly change: { readonly ours: string; readonly theirs: string } | null;
}

export interface ContactCheck {
  readonly yard: string;
  readonly name: string;
  readonly changes: readonly ContactChange[];
}

/** Reports the yard's `fields` as read from anywhere on one HTML page. */
export const pageContacts = (
  yardCode: string,
  html: string,
  fields: readonly ContactField[] = [],
): readonly ContactObservation[] =>
  fields.length === 0 ? [] : [{ kind: "page", yardCode, html, fields }];

const NOT_SHOWN = "not shown";
const OR = " or ";
const MAX_CANDIDATES = 3;
const MAX_OBSERVED_CHARS = 80;
const MAX_JOINED_CHARS = 120;
const PHONE_GAP = String.raw`[\s.()\-\u2010-\u2015]{0,6}`;
/** A ZIP or Canadian postal code. Five digits before "miles" are a car's mileage. */

const POSTAL = String.raw`(?:\d{5}(?!\d|\s*[Mm][Ii](?:[Ll][Ee][Ss]?)?\b)|[A-Z]\d[A-Z]\s?\d[A-Z]\d)`;

const ABBREVIATIONS: ReadonlyMap<string, string> = new Map([
  ["street", "st"],
  ["str", "st"],
  ["road", "rd"],
  ["boulevard", "blvd"],
  ["avenue", "ave"],
  ["av", "ave"],
  ["drive", "dr"],
  ["highway", "hwy"],
  ["lane", "ln"],
  ["court", "ct"],
  ["place", "pl"],
  ["parkway", "pkwy"],
  ["circle", "cir"],
  ["terrace", "ter"],
  ["trail", "trl"],
  ["turnpike", "tpke"],
  ["pike", "pk"],
  ["route", "rt"],
  ["rte", "rt"],
  ["suite", "ste"],
  ["north", "n"],
  ["south", "s"],
  ["east", "e"],
  ["west", "w"],
  ["northeast", "ne"],
  ["northwest", "nw"],
  ["southeast", "se"],
  ["southwest", "sw"],
  ["saint", "st"],
  ["fort", "ft"],
  ["mount", "mt"],
]);

const PHONE_RE = new RegExp(
  String.raw`(?<!\d)(?:\+?1${PHONE_GAP})?(?:\(\d{3}\)|\d{3}[\s.\-\u2010-\u2015])${PHONE_GAP}\d{3}[\s.\-\u2010-\u2015]${PHONE_GAP}\d{4}(?!\d)`,
  "gu",
);

// Every repeat below has a limit, so one huge unbroken word on a page stays cheap to read.

/** A street number through its ZIP or postal code. */
const STREET_RE = new RegExp(
  String.raw`(?<![\w$.\-\u2010-\u2015])[1-9]\d{0,5}(?:[\s,]{1,4}[A-Za-z0-9][\w.'#-]{0,30}){2,9},?\s[A-Z]{2}\.?,?\s${POSTAL}`,
  "gu",
);

const STREET_TYPE_RE =
  /\b(?:st|street|rd|road|blvd|boulevard|ave?|avenue|dr|drive|hwy|highway|ln|lane|ct|court|pl|place|pkwy|parkway|cir|circle|ter|terrace|trl|trail|tpke|turnpike|pike|rt|rte|route|way|loop|sq|square)\b/iu;

const CITY_STATE_RE = new RegExp(
  String.raw`(?<![A-Za-z.'-])([A-Z][A-Za-z.'-]{1,30}(?: [A-Z][A-Za-z.'-]{1,30}){0,2}),?\s([A-Z]{2})\.?,?\s${POSTAL}`,
  "gu",
);

const POSTAL_RE = new RegExp(
  String.raw`(?:\b[A-Z]{2}\.?,?\s|"postalCode"\s?:\s?")(${POSTAL})`,
  "gu",
);

const EMAIL = String.raw`[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}`;
const EMAIL_RE = new RegExp(String.raw`(?<![\w.+-])${EMAIL}`, "gu");
const ONLY_EMAIL_RE = new RegExp(`^${EMAIL}$`, "u");
const DIALED_RE = /[+(]?\d[\d\s().\-\u2010-\u2015]{5,22}\d/u;
const MODEL_YEAR_RE = /^(?:19|20)\d{2}$/u;

/** Site text goes inside quotes in a message an agent reads, so it stays one short
 * plain line that cannot close them. */
const clean = (value: string): string =>
  value
    .replace(/["'`\uFF02\uFF07\p{Pi}\p{Pf}]/gu, "")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .replace(/[\u2010-\u2015]/gu, "-")
    .trim()
    .slice(0, MAX_OBSERVED_CHARS)
    .trim();

/** What a notice may show for a field. A phone is only its number, an email only its address. */
function shownValue(field: ContactField, value: string): string {
  if (field === "phone") return clean(DIALED_RE.exec(value)?.[0] ?? "");

  return field === "email" && !ONLY_EMAIL_RE.test(value.trim()) ? "" : clean(value);
}

/**
 * Drops what stands before the street number, such as a car's model year or stock
 * number. It would change with the cars and send the same notice again.
 */
function streetOnly(match: string): string {
  const numbers = [...match.matchAll(/(?<![\w.'#-])\d{1,6}(?![\w'#-])/gu)];

  const start = numbers.findLastIndex(({ index }, i) =>
    STREET_TYPE_RE.test(match.slice(index, numbers[i + 1]?.index)),
  );

  if (start < 0) return MODEL_YEAR_RE.test(numbers[0]?.[0] ?? "") ? "" : match;

  const number = numbers[start];
  const before = numbers[start - 1];

  // "15980 32 Mile Rd" starts at the first number, "2012 840 Interchange Drive" at the second.
  const isStreetName =
    number !== undefined &&
    before !== undefined &&
    number[0].length <= 2 &&
    before.index + before[0].length + 1 === number.index &&
    !MODEL_YEAR_RE.test(before[0]);

  return match.slice((isStreetName ? before : number)?.index);
}

const addressKey = (value: string): string =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}|['\u2018\u2019`]/gu, "")
    .replace(/\b([nsew])\.\s?([ew])\./gu, "$1$2")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .split(" ")
    .map((word) => ABBREVIATIONS.get(word) ?? word)
    .join(" ");

const phoneKey = (value: string): string => value.replace(/\D/gu, "").replace(/^1(?=\d{10}$)/u, "");

const postalKey = (value: string): string =>
  /^\s*(\d{5})(?:\D|$)/u.exec(value)?.[1] ?? value.toUpperCase().replace(/[^A-Z0-9]/gu, "");

const coordinateKey = (lat: string, lng: string): string =>
  `${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}`;

/** The pin inside a map link: its coordinates, the place it searches for, or the short link. */
function mapKey(value: string): string {
  const raw = value.trim();

  const plain = /^(-?\d+\.\d+),\s*(-?\d+\.\d+)$/u.exec(
    URL.parse(raw)?.searchParams.get("ll") ?? raw,
  );

  if (plain !== null) return coordinateKey(plain[1] ?? "", plain[2] ?? "");

  // A place link can nest several pins. The last one is the place itself.
  const pin = [...raw.matchAll(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/gu)].at(-1);

  if (pin !== undefined) return coordinateKey(pin[1] ?? "", pin[2] ?? "");

  const embed = /!2d(-?\d+\.\d+)!3d(-?\d+\.\d+)/u.exec(raw);

  if (embed !== null) return coordinateKey(embed[2] ?? "", embed[1] ?? "");

  const url = URL.parse(raw);

  if (url === null) return addressKey(raw);

  const place =
    url.searchParams.get("q") ??
    url.searchParams.get("query") ??
    url.searchParams.get("destination") ??
    url.searchParams.get("daddr");

  return place !== null && place.length > 0
    ? addressKey(place)
    : `${url.hostname}${url.pathname}`.replace(/\/$/u, "");
}

const stateKey = (value: string, yard: YardDefinition): string => {
  const key = addressKey(value);

  return key === addressKey(yard.stateName) ? addressKey(yard.state) : key;
};

function contactKey(field: ContactField, value: string, yard: YardDefinition): string {
  switch (field) {
    case "address":
    case "city":
      return addressKey(value);
    case "state":
      return stateKey(value, yard);
    case "postalCode":
      return postalKey(value);
    case "phone":
      return phoneKey(value);
    case "email":
      return value.trim().toLowerCase();
    case "mapUrl":
      return mapKey(value);
  }
}

interface PageDetails {
  readonly text: string;
  readonly addressText: string;
  readonly phones: readonly string[];
  readonly emails: readonly string[];
  readonly maps: readonly string[];
}

const isMapLink = (href: string): boolean =>
  /^(?:https?:)?\/\/(?:maps\.app\.goo\.gl\/|goo\.gl\/maps\/|maps\.google\.|(?:www\.)?google\.[a-z.]+\/maps)/iu.test(
    href,
  );

/** Visible text and structured data, plus the phone, email and map links. */
function readPageDetails(html: string): PageDetails {
  const parts: string[] = [];
  const phones: string[] = [];
  const emails: string[] = [];
  const maps: string[] = [];
  let hidden = 0;
  let structured = false;

  const parser = new Parser({
    onopentag(name, attribs) {
      structured = name === "script" && attribs.type?.toLowerCase() === "application/ld+json";

      if (name === "script" || name === "style") hidden += 1;
      parts.push(" ");

      for (const link of [attribs.href, attribs.src, attribs["data-src"]]) {
        const href = link?.trim() ?? "";

        if (/^tel:/iu.test(href)) {
          const dialed = href
            .slice(4, 100)
            .replace(/%(?:20|28|29|2B|2D)/giu, (code) => decodeURIComponent(code));

          phones.push(DIALED_RE.exec(dialed)?.[0] ?? "");
        } else if (/^mailto:/iu.test(href)) {
          const email = (href.slice(7).split("?")[0] ?? "").replaceAll("%20", " ").trim();

          if (ONLY_EMAIL_RE.test(email)) emails.push(email);
        }

        if (isMapLink(href)) maps.push(href.startsWith("//") ? `https:${href}` : href);
      }
    },
    ontext(chunk) {
      if (hidden === 0 || structured) parts.push(chunk);
    },
    onclosetag(name) {
      if (name === "script" || name === "style") {
        hidden = Math.max(0, hidden - 1);
        structured = false;
      }

      parts.push(" ");
    },
  });

  parser.write(html);
  parser.end();
  const text = parts.join("").replace(/\s+/gu, " ");

  return { text, addressText: ` ${addressKey(text)} `, phones, emails, maps };
}

const matches = (text: string, pattern: RegExp, group = 0): readonly string[] =>
  [...text.matchAll(pattern)].map((match) => match[group] ?? "");

/** Whether our value, already reduced to its key, is anywhere on the page. */
function isOnPage(field: ContactField, key: string, page: PageDetails, yard: YardDefinition) {
  switch (field) {
    case "address":
    case "city":
      return page.addressText.includes(` ${key} `);
    case "state":
      return [key, addressKey(yard.stateName)].some((name) =>
        page.addressText.includes(` ${name} `),
      );
    case "postalCode":
      return /^\d{5}$/u.test(key)
        ? new RegExp(String.raw`(?<!\d)${key}(?!\d)`, "u").test(page.text)
        : page.text.toUpperCase().replace(/[\s-]/gu, "").includes(key);
    case "phone":
      return (
        page.phones.some((phone) => phoneKey(phone) === key) ||
        new RegExp(
          String.raw`(?<!\d)(?:1${PHONE_GAP})?${[...key].join(PHONE_GAP)}(?!\d)`,
          "u",
        ).test(page.text)
      );
    case "email":
      return (
        page.emails.some((email) => email.trim().toLowerCase() === key) ||
        page.text.toLowerCase().includes(key)
      );
    case "mapUrl":
      return page.maps.some((map) => mapKey(map) === key);
  }
}

function pageCandidates(field: ContactField, page: PageDetails): readonly string[] {
  switch (field) {
    case "address":
      return matches(page.text, STREET_RE).map(streetOnly);
    case "city":
      return matches(page.text, CITY_STATE_RE, 1);
    case "state":
      return matches(page.text, CITY_STATE_RE, 2);
    case "postalCode":
      return matches(page.text, POSTAL_RE, 1);
    case "phone":
      return [...page.phones, ...matches(page.text, PHONE_RE)];
    case "email":
      return [...page.emails, ...matches(page.text, EMAIL_RE)];
    case "mapUrl":
      return page.maps;
  }
}

function listCandidates(field: ContactField, page: PageDetails, yard: YardDefinition): string {
  const found = new Map<string, string>();
  let length = 0;

  for (const candidate of pageCandidates(field, page)) {
    const key = contactKey(field, candidate, yard);
    const shown = shownValue(field, candidate);

    if (key.length === 0 || shown.length === 0 || found.has(key)) continue;

    length += shown.length + (found.size > 0 ? OR.length : 0);

    if (length > MAX_JOINED_CHARS) break;

    found.set(key, shown);

    if (found.size === MAX_CANDIDATES) break;
  }

  return found.size === 0 ? NOT_SHOWN : [...found.values()].join(OR);
}

/** Compares one observation with our metadata. Only the result is kept, never the page. */
export function compareContacts(
  observation: ContactObservation,
  yard: YardDefinition,
): readonly ContactFinding[] {
  const yardCode = yard.code;

  const finding = (field: ContactField, ours: string, theirs: string | null): ContactFinding => ({
    yardCode,
    field,
    change: theirs === null ? null : { ours: clean(ours), theirs },
  });

  if (observation.kind === "page") {
    const page = readPageDetails(observation.html);

    return observation.fields.flatMap((field) => {
      const ours = yard[field] ?? "";
      const key = contactKey(field, ours, yard);

      if (key.length === 0) return [];

      return [
        finding(
          field,
          ours,
          isOnPage(field, key, page, yard) ? null : listCandidates(field, page, yard),
        ),
      ];
    });
  }

  const fields: readonly ContactField[] = [
    "address",
    "city",
    "state",
    "postalCode",
    "phone",
    "email",
    "mapUrl",
  ];

  return fields.flatMap((field) => {
    const seen = observation.values[field];

    if (seen === undefined) return [];

    const ours = yard[field] ?? "";
    const theirs = seen ?? "";
    const same = contactKey(field, ours, yard) === contactKey(field, theirs, yard);

    return [finding(field, ours || "none", same ? null : shownValue(field, theirs) || NOT_SHOWN)];
  });
}

/** Keeps the latest reading of each yard's field. */
export function recordContactFindings(
  findings: ContactFinding[],
  latest: readonly ContactFinding[],
): void {
  for (const next of latest) {
    const index = findings.findIndex(
      (old) => old.yardCode === next.yardCode && old.field === next.field,
    );

    if (index >= 0) findings[index] = next;
    else findings.push(next);
  }
}

/** One entry for each accepted yard that was compared, including those that match. */
export const contactChecks = (
  findings: readonly ContactFinding[],
  accepted: readonly YardDefinition[],
): readonly ContactCheck[] =>
  accepted.flatMap((yard) => {
    const own = findings.filter((finding) => finding.yardCode === yard.code);

    return own.length === 0
      ? []
      : [
          {
            yard: yard.code,
            name: yard.name,
            changes: own.flatMap(({ field, change }) =>
              change === null ? [] : [{ field, ...change }],
            ),
          },
        ];
  });
