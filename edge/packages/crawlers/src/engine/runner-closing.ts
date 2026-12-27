import {
  YARD_PART_KEY,
  type PartCompletenessRecord,
  type TransportBlockedYard,
} from "./progress.ts";
import type {
  PaginationStructure,
  PageRequest,
  YardDefinition,
  YardGuardFailure,
} from "./public.ts";
import { SecondRead, SecondReadMode } from "./second-read.ts";

const CLOSING_KEY_PREFIX = "closing::";
const EMPTY_PAGE_LIST: readonly PageRequest[] = [];

export function isClosingKey(key: string): boolean {
  return key.startsWith(CLOSING_KEY_PREFIX);
}

export function originPageKey(key: string): string {
  return key.startsWith(CLOSING_KEY_PREFIX) ? key.slice(CLOSING_KEY_PREFIX.length) : key;
}

function selectBookendPages(pages: readonly PageRequest[]): readonly PageRequest[] {
  const explicit = pages.filter(
    (page) => page.secondRead === "bookend" || page.secondRead === "required",
  );

  if (explicit.length > 0) return explicit;

  const eligible = pages.filter((page) => page.secondRead !== "skip");

  if (eligible.length <= 2) return eligible;

  const first = eligible[0];
  const last = eligible[eligible.length - 1];

  return first !== undefined && last !== undefined ? [first, last] : eligible;
}

export function selectClosingPagesForYards(input: {
  readonly pagination: PaginationStructure;
  readonly yards: readonly YardDefinition[];
  readonly closingCandidates: readonly PageRequest[];
  readonly partRecords: readonly PartCompletenessRecord[];
  readonly transportBlockedYards: readonly TransportBlockedYard[];
  readonly guardFailures: readonly YardGuardFailure[];
  readonly doneKeySet: ReadonlySet<string>;
}): readonly PageRequest[] {
  const blockedSet = new Set(input.transportBlockedYards.map((entry) => entry.yardCode));
  const guardFailedSet = new Set(input.guardFailures.map((entry) => entry.yardCode));
  const closingPages: PageRequest[] = [];

  for (const yard of input.yards) {
    if (blockedSet.has(yard.code) || guardFailedSet.has(yard.code)) continue;

    const yardPart = input.partRecords.find(
      (r) => r.yardCode === yard.code && r.partKey === YARD_PART_KEY,
    );

    const yardCandidates = input.closingCandidates.filter((c) => c.yardCode === yard.code);

    const derived = SecondRead.deriveMode(input.pagination, {
      listingPageCount: yardPart?.listingPages ?? yardCandidates.length,
      observedCount: yardPart?.observedRows ?? 0,
      claimedTotal: yardPart?.claimedTotal ?? null,
      truncated: yardPart?.truncated ?? false,
    });

    const selected = SecondReadMode.$match(derived, {
      None: () => EMPTY_PAGE_LIST,
      FullYard: () => yardCandidates,
      Bookends: () => selectBookendPages(yardCandidates),
    });

    for (const candidate of selected) {
      const closingPage: PageRequest = {
        ...candidate,
        key: `${CLOSING_KEY_PREFIX}${candidate.key}`,
      };

      if (!input.doneKeySet.has(closingPage.key)) closingPages.push(closingPage);
    }
  }

  return closingPages;
}
