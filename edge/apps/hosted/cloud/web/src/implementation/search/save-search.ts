import type { BuyerEvent } from "@junkyard-index/marketing/buyer-events";
import {
  resolveSavedSearchCriteria,
  savedSearchCriteria,
  savedSearchCriteriaKey,
  SaveSearchOnce,
  withSearchOrigin,
  type SaveOnceResult,
} from "@junkyard-index/search/saved-search";
import type { SearchUrl } from "@junkyard-index/search/url";
import { Option, Result, Schema } from "effect";
import { Submission } from "../auth/submission.ts";
import { suggestSavedSearchName } from "../saved-searches/editor.tsx";

const { name, query, filters } = SaveSearchOnce.fields;

// `page` tells whether the search on the page is still the one that was submitted.
const Form = Schema.Struct({ name, query, filters, page: Schema.String });

type Form = typeof Form.Type;

/** A search someone chose to save on this device, waiting until they are signed in. */
export type SaveSearch = Submission<Form>;

export interface SaveFailure {
  /** 0 when no answer came back. */
  readonly status: number;
  readonly message: string;
}

export type SaveOutcome = SaveOnceResult | ({ readonly outcome: "failed" } & SaveFailure);

function pageKey(search: SearchUrl): string {
  const criteria = savedSearchCriteria(search);

  // Criteria leave out a radius whose location the address does not name.
  return JSON.stringify([
    savedSearchCriteriaKey(criteria.query, criteria.filters),
    search.radius ?? null,
  ]);
}

const toCommand = (requestId: string, form: Omit<Form, "page">): SaveSearchOnce => ({
  action: "save_once",
  requestId,
  name: form.name,
  query: form.query,
  filters: form.filters,
});

const decode = Schema.decodeUnknownOption(SaveSearchOnce);

/** What the save window would save untouched, or null when it would ask for something first. */
function form(search: SearchUrl, origin: SearchUrl["area"] | null): Form | null {
  const searchWithOrigin = withSearchOrigin(search, origin);
  const resolved = resolveSavedSearchCriteria(searchWithOrigin);

  if (!resolved.ok) return null;

  const draft = {
    name: suggestSavedSearchName(searchWithOrigin),
    query: resolved.query,
    filters: resolved.filters,
  };

  return Option.isSome(decode(toCommand(crypto.randomUUID(), draft)))
    ? { ...draft, page: pageKey(search) }
    : null;
}

const matches = (submitted: Form, search: SearchUrl) => submitted.page === pageKey(search);

const command = (submission: SaveSearch) => toCommand(submission.id, submission.form);

async function send(
  submission: SaveSearch,
  io: {
    readonly post: (command: SaveSearchOnce) => Promise<Result.Result<SaveOnceResult, SaveFailure>>;
    readonly record: (event: BuyerEvent) => void;
  },
): Promise<SaveOutcome> {
  const answer = await io.post(command(submission));

  if (Result.isFailure(answer)) {
    // 401: they came back without signing in, so there was nothing to save it to.
    if (answer.failure.status !== 401)
      io.record({
        event: "saved_search_failed",
        properties: { tier: "unconfirmed", status: answer.failure.status },
      });

    return { outcome: "failed", ...answer.failure };
  }

  if (answer.success.outcome === "saved")
    io.record({
      event: "saved_search_created",
      properties: {
        tier: answer.success.tier,
        has_query: submission.form.query.trim().length > 0,
        has_filters: Object.keys(submission.form.filters).length > 0,
        email_alerts_enabled: false,
        discord_alerts_enabled: false,
      },
    });

  return answer.success;
}

export const SaveSearch = {
  ...Submission.make("jyi:save-search", Form),
  form,
  matches,
  command,
  send,
} as const;
