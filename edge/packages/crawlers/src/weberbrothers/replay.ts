import type { OrdinaryProviderArchive } from "../ordinary-provider-archive.ts";
import { sha256, verifiedNativeUtf8 } from "../ordinary-provider-archive.ts";
import { WEBERBROTHERS_MAX_RESPONSE_BYTES } from "./html.ts";
import {
  parseWeberbrothersCatalog,
  parseWeberbrothersDetail,
  type WeberbrothersCatalog,
  type WeberbrothersPost,
} from "./page.ts";
import { weberbrothersEvidence, type WeberbrothersEvidence } from "./snapshot.ts";
import { WEBERBROTHERS_CATALOG, WEBERBROTHERS_YARD } from "./yard.ts";

type Entry =
  | { phase: "opening"; page: WeberbrothersCatalog }
  | { phase: "detail"; evidence: WeberbrothersEvidence }
  | { phase: "closing" };

type Progress = {
  openings: WeberbrothersCatalog[];
  posts: WeberbrothersPost[];
  records: WeberbrothersEvidence[];
  closing: number;
};

export const emptyWeberbrothersReplay = (): Progress => ({
  openings: [],
  posts: [],
  records: [],
  closing: 0,
});

export function advanceWeberbrothersReplay(progress: Progress, entries: readonly Entry[]) {
  for (const entry of entries) {
    switch (entry.phase) {
      case "opening":
        progress.openings.push(entry.page);
        progress.posts.push(...entry.page.posts);
        break;
      case "detail":
        progress.records.push(entry.evidence);
        break;
      case "closing":
        progress.closing++;
        break;
    }
  }
}

const emptyRequest = sha256("");
const maxSegmentBytes = 16 * 1024 * 1024;

type Attempt = OrdinaryProviderArchive["attempts"][number];

function verify(attempt: Attempt, url: string) {
  const { sentAt, receivedAt, finishedAt, status, document } = attempt;

  if (
    attempt.target !== url ||
    URL.parse(url)?.href !== url ||
    attempt.yard !== WEBERBROTHERS_YARD.code ||
    attempt.method !== "GET" ||
    attempt.requestSha256 !== emptyRequest ||
    (receivedAt === null) !== (status === null) ||
    (receivedAt !== null && receivedAt < sentAt) ||
    (finishedAt !== null && (receivedAt === null || finishedAt < receivedAt)) ||
    (document !== null &&
      (status !== 200 ||
        receivedAt === null ||
        finishedAt === null ||
        !verifiedNativeUtf8(document, WEBERBROTHERS_MAX_RESPONSE_BYTES)))
  )
    throw new Error("Weber Brothers receipt differs from the expected native GET or body.");

  return document;
}

// Keep each Workflow step output small. Only compact donor evidence survives;
// raw HTML and rejected row payloads stay in the sealed archive.
export function readWeberbrothersSegment(progress: Progress, archive: OrdinaryProviderArchive) {
  const entries: Entry[] = [];
  const newOpenings: WeberbrothersCatalog[] = [];
  const newPosts: WeberbrothersPost[] = [];
  let records = progress.records.length;
  let closing = progress.closing;
  let bytes = 0;

  const openingAt = (index: number) =>
    progress.openings[index] ?? newOpenings[index - progress.openings.length];

  const postAt = (index: number) =>
    progress.posts[index] ?? newPosts[index - progress.posts.length];

  for (const attempt of archive.attempts) {
    const openings = progress.openings.length + newOpenings.length;
    const terminal = openingAt(0)?.lastPage;
    const opening = terminal === undefined || openings < terminal;
    const post = opening ? undefined : postAt(records);
    const closingPage = opening || post ? undefined : openingAt(closing);

    const expected = opening
      ? openings === 0
        ? WEBERBROTHERS_CATALOG
        : openingAt(openings - 1)?.next
      : (post?.url ?? closingPage?.url);

    if (!expected)
      throw new Error("Weber Brothers receipts extend beyond the terminal page or overlap.");

    const document = verify(attempt, expected);

    if (!document) continue;

    bytes += document.nativeUtf8?.bytes ?? 0;

    if (opening) {
      const page = parseWeberbrothersCatalog(document.text, expected);

      if (page.page !== openings + 1 || (terminal !== undefined && terminal !== page.lastPage))
        throw new Error("Weber Brothers opening pagination changed.");

      newOpenings.push(page);
      newPosts.push(...page.posts);
      entries.push({ phase: "opening", page });
    } else if (post) {
      entries.push({
        phase: "detail",
        evidence: weberbrothersEvidence(parseWeberbrothersDetail(document.text, post)),
      });
      records++;
    } else {
      const page = parseWeberbrothersCatalog(document.text, expected);

      if (!closingPage || sha256(JSON.stringify(page)) !== sha256(JSON.stringify(closingPage)))
        throw new Error("Weber Brothers closing membership differs from the opening catalog.");

      closing++;
      entries.push({ phase: "closing" });
    }
  }

  if (
    entries.length !== archive.checkpoint.pagesAfter - archive.checkpoint.pagesBefore ||
    bytes > maxSegmentBytes
  )
    throw new Error("Weber Brothers segment does not reconcile with its winning checkpoint.");

  return { entries, bytes };
}

export function completeWeberbrothersReplay(progress: Progress) {
  const links = new Map<number, string>();

  for (const page of progress.openings) {
    for (const link of page.links) {
      const prior = links.get(link.page);

      if (prior !== undefined && prior !== link.url) return false;
      links.set(link.page, link.url);
    }
  }

  return (
    progress.openings.length > 0 &&
    progress.openings.length === progress.openings[0]?.lastPage &&
    progress.closing === progress.openings.length &&
    progress.posts.length === progress.records.length &&
    new Set(progress.posts.map((post) => post.url)).size === progress.posts.length &&
    new Set(progress.posts.map((post) => post.nativePostId)).size === progress.posts.length
  );
}
