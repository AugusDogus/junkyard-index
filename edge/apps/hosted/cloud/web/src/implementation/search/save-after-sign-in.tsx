import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import type { SearchUrl } from "@junkyard-index/search/url";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AuthDialog } from "../auth/auth-dialog.tsx";
import { saveSearchOnce } from "../saved-searches/client.ts";
import { SaveSearch, type SaveOutcome } from "./save-search.ts";
import { buildSaveOutcomeNotice } from "./saved-search-prompt.ts";
import type { UpgradeTrigger } from "./upgrade-modal.tsx";

interface SearchPage {
  /** The search on the page, with what is typed but not searched yet. */
  readonly search: SearchUrl;
  readonly origin: SearchUrl["area"] | null;
  readonly signedIn: boolean;
  /** This search's address, opening the save window. */
  readonly windowHref: string;
  /** Loads the page again as the person who just signed in. */
  readonly refresh: () => Promise<void>;
  /** Reads the saved searches again. */
  readonly refreshSaved: () => void;
  readonly openWindow: () => Promise<void>;
  readonly closeWindow: () => Promise<void>;
  /** The free account's one search is in use. */
  readonly openLimit: () => void;
  /** Opens the inline trial upgrade modal (e.g. turning on arrival alerts right after a free save). */
  readonly onUpgrade: (trigger: UpgradeTrigger) => void;
}

type SignInFor =
  | { readonly next: "save"; readonly submission: SaveSearch }
  /** The search has no name to suggest, or cannot be saved as it is. */
  | { readonly next: "open_window" };

/** Lets a guest save the search on the page: sign in, and it saves itself once. */
export function useSaveAfterSignIn(page: SearchPage) {
  const [signInFor, setSignInFor] = useState<SignInFor | null>(null);

  const [shown, setShown] = useState<{
    readonly submission: SaveSearch;
    readonly outcome: SaveOutcome;
  } | null>(null);

  // Until this is known, an address that opens the save window waits: the search may save itself.
  const [returning, setReturning] = useState<"checking" | "saving" | null>("checking");
  const [retrying, setRetrying] = useState(false);
  const latest = useRef(page);
  latest.current = page;

  /** Sends a search that was already taken from storage, so it can only be sent once. */
  const send = async (submission: SaveSearch): Promise<SaveOutcome> => {
    SaveSearch.sending(submission);

    const outcome = await SaveSearch.send(submission, {
      post: saveSearchOnce,
      record: recordBuyerEvent,
    });

    // Without an answer the search keeps its id, so trying again cannot save it twice.
    if (outcome.outcome !== "failed" || (outcome.status > 0 && outcome.status < 500))
      SaveSearch.answered();

    if (outcome.outcome !== "failed") IntentDrafts.clearPendingReturn();

    return outcome;
  };

  const start = () => {
    const { search, origin } = latest.current;
    const form = SaveSearch.form(search, origin ?? null);
    setShown(null);
    setSignInFor(
      form ? { next: "save", submission: SaveSearch.hold(form) } : { next: "open_window" },
    );
  };

  const afterSignIn = async (reason: SignInFor) => {
    if (reason.next === "open_window") {
      await latest.current.refresh();
      setSignInFor(null);

      return latest.current.openWindow();
    }

    const { submission } = reason;
    const taken = await SaveSearch.take(submission);
    const unchanged = SaveSearch.matches(submission.form, latest.current.search);
    const outcome = taken && unchanged ? await send(submission) : null;
    await latest.current.refresh();

    if (outcome) setShown({ submission, outcome });

    setSignInFor(null);

    if (!unchanged) await latest.current.openWindow();
  };

  const retry = async (previous: SaveSearch) => {
    if (!latest.current.signedIn) return start();

    setRetrying(true);
    const submission = SaveSearch.hold(previous.form);

    if (await SaveSearch.take(submission)) {
      setShown({ submission, outcome: await send(submission) });
      latest.current.refreshSaved();
    }

    setRetrying(false);
  };

  const resumedRef = useRef(false);

  // Back from Discord or the full sign-in page. Only a search this tab left with is ever saved.
  useEffect(() => {
    if (resumedRef.current) return;

    resumedRef.current = true;
    void (async () => {
      const returned = await SaveSearch.takeReturning();

      if (!returned) return setReturning(null);

      const { submission, expired } = returned;

      if (expired || !SaveSearch.matches(submission.form, latest.current.search)) {
        setReturning(null);

        if (latest.current.signedIn) await latest.current.openWindow();

        return;
      }

      setReturning("saving");
      // First, so a reload does not ask again about a search that is already saved.
      await latest.current.closeWindow();
      const outcome = await send(submission);
      latest.current.refreshSaved();
      setShown({ submission, outcome });
      setReturning(null);
    })();
  }, []);

  const atLimit = shown?.outcome.outcome === "limit";
  const { signedIn } = page;

  useEffect(() => {
    if (!atLimit || !signedIn) return;

    setShown(null);
    latest.current.openLimit();
  }, [atLimit, signedIn]);

  return {
    start,
    /** The save window waits for this. */
    returning: returning !== null,
    saving: returning === "saving",
    noticeShown: shown !== null,
    dismiss: () => setShown(null),
    notice: shown && (
      <SaveOutcomeNotice
        outcome={shown.outcome}
        retrying={retrying}
        onRetry={() => void retry(shown.submission)}
        onUpgrade={page.onUpgrade}
        onDismiss={() => setShown(null)}
      />
    ),
    dialog: signInFor && (
      <AuthDialog
        title="Save this search"
        description={
          signInFor.next === "save"
            ? `Create a free account or sign in. "${signInFor.submission.form.name}" is saved right after.`
            : "Create a free account or sign in, then name your search."
        }
        finish={signInFor.next === "save" ? "save" : "continue"}
        returnTo={page.windowHref}
        onSignedIn={() => afterSignIn(signInFor)}
        onLeave={() => {
          if (signInFor.next === "save") SaveSearch.leave(signInFor.submission);
        }}
        onCancel={() => {
          if (signInFor.next === "save") SaveSearch.discard(signInFor.submission);

          setSignInFor(null);
        }}
      />
    ),
  };
}

export function SaveOutcomeNotice({
  outcome,
  retrying,
  onRetry,
  onUpgrade,
  onDismiss,
}: {
  readonly outcome: SaveOutcome;
  readonly retrying: boolean;
  readonly onRetry: () => void;
  readonly onUpgrade: (trigger: UpgradeTrigger) => void;
  readonly onDismiss: () => void;
}) {
  const box = useRef<HTMLElement>(null);
  const notice = buildSaveOutcomeNotice(outcome);
  const upgrade = notice.upgrade;

  // The button that asked for this may be gone, and the notice sits above the results.
  useEffect(() => box.current?.focus(), [outcome]);

  return (
    <aside
      ref={box}
      tabIndex={-1}
      role={outcome.outcome === "failed" ? "alert" : "status"}
      aria-label="Saved search result"
      className="guest-subscription-notice bg-card text-card-foreground mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm outline-none"
    >
      <div className="flex flex-col gap-0.5">
        <p className="font-medium">{notice.heading}</p>
        <p className="text-muted-foreground text-xs">{notice.description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onDismiss} className="guest-link">
          Dismiss
        </button>
        {notice.link ? (
          <a
            href={notice.link.href}
            className={notice.link.primary ? "guest-btn-primary" : undefined}
          >
            {notice.link.label}
          </a>
        ) : (
          <button type="button" disabled={retrying} aria-busy={retrying} onClick={onRetry}>
            {retrying && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
            Try again
          </button>
        )}
        {upgrade && (
          <button
            type="button"
            className="guest-btn-primary"
            onClick={() =>
              onUpgrade({
                kind: "alert_cta",
                surface: "search_saved",
                returnTo: upgrade.returnTo,
              })
            }
          >
            {upgrade.label}
          </button>
        )}
      </div>
    </aside>
  );
}
