import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { Schema } from "effect";
import { useEffect, useState } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { accountAuthority } from "./client.ts";
import { Credentials } from "./credentials.tsx";
import { Recovery } from "./recovery.tsx";
import "./auth.css";

const viewer = Schema.Struct({ kind: Schema.Literals(["account", "guest"]) });

function extractPersistableReturn(destination: string): string | null {
  const direct = AuthPage.safeCheckoutReturn(destination);

  if (direct) return direct;

  try {
    const parsed = new URL(destination, AuthPage.site);

    if (parsed.pathname === "/subscribe") {
      return AuthPage.safeCheckoutReturn(parsed.searchParams.get("returnTo"));
    }
  } catch {
    return null;
  }

  return null;
}

export function AuthScreen({ page, search }: { readonly page: AuthPage; readonly search: string }) {
  const [authority, setAuthority] = useState<"pending" | "active" | "handoff" | "unavailable">(
    "pending",
  );

  const [token, setToken] = useState<string | null>(() =>
    page === "reset-password" ? new URLSearchParams(search).get("token") : null,
  );

  const urlDestination = AuthPage.returnTo(search);
  const [destination, setDestination] = useState(urlDestination);
  const identity = page === "sign-in" || page === "sign-up";
  const config = AuthPage.pages[page];

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hasExplicitReturn = params.has("returnTo");

    if (hasExplicitReturn) {
      const explicit = AuthPage.returnTo(window.location.search);
      setDestination(explicit);
      const persistable = extractPersistableReturn(explicit);

      if (persistable) IntentDrafts.savePendingReturn({ path: persistable });
    } else {
      const pending = IntentDrafts.readPendingReturn();

      if (pending) setDestination(pending.path);
      else setDestination(urlDestination);
    }
  }, [urlDestination]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    if (page === "reset-password")
      setToken(new URLSearchParams(window.location.search).get("token"));

    accountAuthority(signal)
      .then((mode) => {
        if (!signal.aborted)
          setAuthority(
            mode === "handoff" && window.location.origin === AuthPage.site ? "unavailable" : mode,
          );
      })
      .catch(() => {
        if (!signal.aborted) setAuthority("unavailable");
      });

    if (identity) {
      fetch("/api/dashboard/viewer", {
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      })
        .then(
          async (response) =>
            response.ok &&
            Schema.decodeUnknownSync(viewer)(await response.json()).kind === "account",
        )
        .then((signedIn) => {
          if (signedIn && !signal.aborted) {
            const target = destination.startsWith("/auth/") ? "/search" : destination;

            if (!target.startsWith("/subscribe")) IntentDrafts.clearPendingReturn();
            window.location.replace(target);
          }
        })
        .catch(() => {
          /* Session lookup never grants access on failure. */
        });
    }

    return () => controller.abort();
  }, [identity, destination, page]);

  return (
    <main className="shell w-full py-8 md:py-12">
      <section
        className="auth-card bg-card text-card-foreground mx-auto w-full max-w-sm rounded-xl border p-6 sm:p-8"
        aria-labelledby="auth-title"
      >
        <div className="mb-6 flex flex-col gap-1.5 text-center">
          <h1 id="auth-title" className="text-xl leading-tight font-semibold tracking-tight">
            {config.heading}
          </h1>
          <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
            {config.description}
          </p>
        </div>
        <noscript>
          <p className="mb-4">Enable JavaScript to use account forms.</p>
        </noscript>
        {authority === "handoff" && (
          <p className="mb-4" role="status">
            Accounts are managed on Junkyard Index.{" "}
            <a rel="noreferrer" href={AuthPage.handoff(page, window.location.search)}>
              Continue on Junkyard Index
            </a>
          </p>
        )}
        {authority === "unavailable" && (
          <p role="alert" className="mb-4">
            Account service unavailable. Reload the page to try again.
          </p>
        )}
        {identity ? (
          <Credentials page={page} destination={destination} ready={authority === "active"} />
        ) : (
          <Recovery
            reset={page === "reset-password"}
            token={token}
            ready={authority === "active"}
            destination={destination}
          />
        )}
      </section>
    </main>
  );
}
