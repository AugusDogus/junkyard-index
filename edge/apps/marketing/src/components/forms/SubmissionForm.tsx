import { CircleAlert, CircleCheck, Mail, Send, Warehouse } from "lucide-react";
import { useEffect, useState, type SubmitEvent } from "react";
import { ContactFields, YardFields } from "./Fields.tsx";
import { type FormKind, loadAccountEmail, submit } from "./submit.ts";

const copy = {
  contact: {
    title: "Contact Us",
    introduction: "Have a question, feedback, or need help? We'd love to hear from you.",
    accepted: "Message Sent!",
    thanks: "Thanks for reaching out. We'll get back to you as soon as possible.",
    again: "Send Another Message",
    pending: "Sending...",
    action: "Send Message",
    icon: Mail,
    fields: ContactFields,
  },
  "request-yard": {
    title: "Request a Yard",
    introduction:
      "Know a salvage yard we don't have yet? Tell us the name and we'll look into adding it.",
    accepted: "Request Received!",
    thanks: "Thanks for the suggestion. We'll review it and reach out if we add the yard.",
    again: "Request Another Yard",
    pending: "Submitting...",
    action: "Submit Request",
    icon: Warehouse,
    fields: YardFields,
  },
};

const button =
  "board-step inline-flex h-9 items-center justify-center gap-2 rounded-md border px-4 py-2 text-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-50";

type FormState = { kind: "idle" | "pending" } | Awaited<ReturnType<typeof submit>>;

export function SubmissionForm({ kind }: { kind: FormKind }) {
  const [state, setState] = useState<FormState>({ kind: "idle" });
  const [accountEmail, setAccountEmail] = useState("");
  const [email, setEmail] = useState<string | null>(null);
  const page = copy[kind];

  useEffect(() => {
    const controller = new AbortController();
    loadAccountEmail(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && value) setAccountEmail(value);
      })
      .catch(() => {
        /* An offline visitor can still type an email. */
      });

    return () => controller.abort();
  }, []);

  const send = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (state.kind === "pending") return;
    const fields = new FormData(event.currentTarget);
    setState({ kind: "pending" });
    const next = await submit(kind, fields);

    if (next.kind === "success") setEmail(null);
    setState(next);
  };

  return (
    <>
      <div className="mb-8 text-center">
        <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-signal-fill/10">
          <page.icon aria-hidden="true" className="size-6 text-signal" />
        </div>
        <h1 className="mb-2 text-3xl font-medium tracking-tight">{page.title}</h1>
        <p
          className={
            kind === "request-yard" ? "text-muted-foreground text-balance" : "text-muted-foreground"
          }
        >
          {page.introduction}
        </p>
        {kind === "contact" && (
          <p className="text-muted-foreground mt-4 rounded-lg border border-rule bg-paper-3 px-4 py-3 text-left text-sm leading-relaxed">
            Looking for a specific car part? Junkyard Index lists whole donor vehicles at salvage
            yards and does not sell parts directly.{" "}
            <a
              href="/search"
              className="text-foreground font-medium underline underline-offset-4 hover:opacity-80"
            >
              Search live inventory
            </a>{" "}
            to contact the yard directly, or{" "}
            <a
              href="/bounties"
              className="text-foreground font-medium underline underline-offset-4 hover:opacity-80"
            >
              post a parts bounty for a local puller
            </a>
            .
          </p>
        )}
      </div>
      {state.kind === "success" ? (
        <div className="rounded-lg border border-rule bg-paper-3 p-8 text-center" role="status">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-green-500/10">
            <CircleCheck aria-hidden="true" className="size-6 text-green-500" />
          </div>
          <h2 className="mb-2 text-xl font-medium">{page.accepted}</h2>
          <p className="text-muted-foreground mb-6">{page.thanks}</p>
          <button
            type="button"
            className={button + " border-rule-strong hover:bg-paper-2"}
            onClick={() => setState({ kind: "idle" })}
          >
            {page.again}
          </button>
        </div>
      ) : (
        <form method="post" action={"/api/" + kind} onSubmit={send}>
          <fieldset disabled={state.kind === "pending"} className="space-y-6">
            {state.kind === "error" && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-lg border border-error/50 bg-error/10 p-4 text-sm text-error"
              >
                <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
                {state.message}
              </div>
            )}
            <page.fields email={email ?? accountEmail} edit={setEmail} />
            <button
              type="submit"
              className={
                button +
                " w-full border-signal-fill bg-signal-fill text-signal-ink hover:border-signal-fill-hover hover:bg-signal-fill-hover"
              }
            >
              {state.kind === "pending" ? (
                page.pending
              ) : (
                <>
                  <Send aria-hidden="true" className="mr-2 size-4" />
                  {page.action}
                </>
              )}
            </button>
          </fieldset>
        </form>
      )}
    </>
  );
}
