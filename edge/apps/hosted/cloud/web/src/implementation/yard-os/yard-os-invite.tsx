import { YardOsInvitePreviewResponse } from "@junkyard-index/hosted-cloud-web/yard-os";
import { Option, Schema } from "effect";
import { AlertCircle, ArrowLeft, CheckCircle2, Loader2, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import "./yard-os.css";

const decodePreview = Schema.decodeUnknownOption(YardOsInvitePreviewResponse);

const ErrorPayload = Schema.Struct({ error: Schema.String });
const decodeError = Schema.decodeUnknownOption(ErrorPayload);

export interface YardOsInvitePageProps {
  readonly token: string;
}

export function YardOsInvitePage({ token }: YardOsInvitePageProps) {
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<YardOsInvitePreviewResponse | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    async function load() {
      setLoading(true);
      setError(null);

      try {
        const res = await fetch(`/api/yard-os/invites/${encodeURIComponent(token)}`, {
          cache: "no-store",
        });

        const raw: unknown = await res.json().catch(() => null);
        const parsed = decodePreview(raw);

        if (!active) return;

        if (Option.isSome(parsed)) {
          setPreview(parsed.value);
        } else {
          setPreview({ kind: "invalid", reason: "Could not read this invite link." });
        }
      } catch {
        if (active) {
          setPreview({
            kind: "invalid",
            reason: "Network error while checking this invite. Try refreshing.",
          });
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();

    return () => {
      active = false;
    };
  }, [token]);

  async function handleAccept() {
    setAccepting(true);
    setError(null);

    try {
      const res = await fetch(`/api/yard-os/invites/${encodeURIComponent(token)}/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });

      if (res.ok) {
        window.location.assign("/yard-os");

        return;
      }

      const raw: unknown = await res.json().catch(() => null);
      const parsedErr = decodeError(raw);
      setError(
        Option.isSome(parsedErr)
          ? parsedErr.value.error
          : "Could not accept this invite. Verify you are signed in with the right account.",
      );
    } catch {
      setError("Network error while accepting invite. Try again.");
    } finally {
      setAccepting(false);
    }
  }

  const returnTo = encodeURIComponent(`/yard-os/invite/${token}`);

  return (
    <div className="flex min-h-dvh flex-col bg-zinc-100 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50">
      <header className="border-b-2 border-zinc-900 bg-zinc-950 px-4 py-3 text-zinc-50 dark:border-zinc-800">
        <div className="mx-auto flex max-w-xl items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <a
              href="/yard-os"
              aria-label="Back to Yard OS"
              className="yard-press flex size-9 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </a>
            <span className="rounded bg-amber-500 px-1.5 py-0.5 font-mono text-xs font-bold text-zinc-950 uppercase">
              Yard OS Invite
            </span>
          </div>
          <a href="/yard-os/demo" className="text-xs font-semibold text-zinc-300 underline">
            Try Demo
          </a>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-xl flex-1 items-center justify-center px-4 py-10">
        <section className="w-full rounded-2xl border-2 border-zinc-900 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900">
          {loading && (
            <div className="flex items-center gap-3 py-6">
              <Loader2 className="size-5 animate-spin text-amber-600" aria-hidden="true" />
              <span className="text-sm font-semibold">Checking operator invite...</span>
            </div>
          )}

          {!loading && preview && preview.kind === "invalid" && (
            <div>
              <AlertCircle className="size-7 text-red-600 dark:text-red-400" aria-hidden="true" />
              <h1 className="mt-3 text-xl font-bold text-balance">Invite unavailable</h1>
              <p className="mt-2 text-sm leading-relaxed text-pretty text-zinc-600 dark:text-zinc-300">
                {preview.reason}
              </p>
              <div className="mt-5 flex flex-wrap gap-2">
                <a
                  href="/yard-os"
                  className="yard-press inline-flex min-h-12 items-center rounded-xl bg-zinc-950 px-4 text-sm font-bold text-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                >
                  Open Yard OS
                </a>
                <a
                  href="/yard-os/demo"
                  className="yard-press inline-flex min-h-12 items-center rounded-xl border-2 border-zinc-300 px-4 text-sm font-semibold dark:border-zinc-700"
                >
                  Try Interactive Demo
                </a>
              </div>
            </div>
          )}

          {!loading && preview && preview.kind === "valid" && (
            <div>
              <div className="flex items-center gap-2">
                <ShieldCheck
                  className="size-6 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
                <span className="rounded bg-zinc-950 px-2 py-0.5 font-mono text-xs font-bold text-amber-400 uppercase dark:bg-amber-500 dark:text-zinc-950">
                  Role: {preview.role}
                </span>
              </div>

              <h1 className="mt-3 text-2xl font-extrabold text-balance">Join {preview.yardName}</h1>
              <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-300">
                {preview.city}, {preview.state} · Scan VIN barcodes, attach photos, and publish
                donor vehicles straight from your phone.
              </p>

              {preview.emailRestricted && (
                <p className="mt-3 rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs font-medium text-zinc-900 dark:bg-amber-950/40 dark:text-amber-100">
                  This invite is pinned to a specific email address. Sign in with the invited email
                  to accept.
                </p>
              )}

              {error && (
                <div
                  role="alert"
                  className="mt-4 flex items-start gap-2 rounded-xl border-2 border-red-600 bg-red-50 p-3 text-sm font-medium text-red-900 dark:bg-red-950/50 dark:text-red-200"
                >
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}

              <div className="mt-6 space-y-2.5">
                {!preview.authenticated ? (
                  <a
                    href={`/auth/sign-in?returnTo=${returnTo}`}
                    className="yard-press flex min-h-14 w-full items-center justify-center rounded-xl bg-amber-500 px-4 text-base font-extrabold text-zinc-950"
                  >
                    Sign In to Accept Invite
                  </a>
                ) : preview.alreadyMember ? (
                  <a
                    href="/yard-os"
                    className="yard-press flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 text-base font-extrabold text-white"
                  >
                    <CheckCircle2 className="size-5" aria-hidden="true" />
                    <span>Already a Member · Open Yard OS</span>
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled={accepting}
                    onClick={() => void handleAccept()}
                    className="yard-press flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-zinc-950 px-4 text-base font-extrabold text-amber-400 disabled:opacity-50 dark:bg-amber-500 dark:text-zinc-950"
                  >
                    {accepting ? (
                      <>
                        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
                        <span>Joining yard...</span>
                      </>
                    ) : (
                      <span>Accept Invite &amp; Start Scanning</span>
                    )}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
