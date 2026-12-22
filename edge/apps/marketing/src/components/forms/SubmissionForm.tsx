import { CircleAlert, CircleCheck, Loader2, Mail, Send, Warehouse } from "lucide-react";
import { useEffect, useState, type SubmitEvent } from "react";
import { cn } from "cn";
import { buttonVariants } from "../ui/button-variants.ts";
import { ContactFields, YardFields } from "./Fields.tsx";
import { type FormKind, loadAccountEmail, submit } from "./submit.ts";

const copy = {
  contact: {
    title: "Contact Us",
    introduction: "Have a question, feedback, or need help? We'd love to hear from you.",
    accepted: "Message Sent!",
    thanks: "Thanks for reaching out. We'll get back to you as soon as possible.",
    again: "Send Another Message",
    pending: "Sending",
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
    pending: "Submitting",
    action: "Submit Request",
    icon: Warehouse,
    fields: YardFields,
  },
};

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
        <div className="bg-muted border-border mx-auto mb-4 flex size-12 items-center justify-center rounded-full border">
          <page.icon aria-hidden="true" className="text-foreground size-5" />
        </div>
        <h1 className="mb-2 text-3xl font-semibold tracking-tight text-balance">{page.title}</h1>
        <p className="text-muted-foreground text-pretty">{page.introduction}</p>
        {kind === "contact" && (
          <p className="border-border bg-card text-muted-foreground mt-4 rounded-xl border px-4 py-3 text-left text-sm leading-relaxed">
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
        <div className="border-border bg-card rounded-xl border p-8 text-center" role="status">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-emerald-500/12">
            <CircleCheck
              aria-hidden="true"
              className="size-6 text-emerald-600 dark:text-emerald-400"
            />
          </div>
          <h2 className="mb-2 text-xl font-semibold">{page.accepted}</h2>
          <p className="text-muted-foreground mb-6 text-sm">{page.thanks}</p>
          <button
            type="button"
            className={cn(buttonVariants({ variant: "outline", size: "lg" }))}
            onClick={() => setState({ kind: "idle" })}
          >
            {page.again}
          </button>
        </div>
      ) : (
        <form
          method="post"
          action={"/api/" + kind}
          onSubmit={send}
          className="border-border bg-card rounded-xl border p-6 sm:p-8"
        >
          <fieldset disabled={state.kind === "pending"} className="flex min-w-0 flex-col gap-5">
            {state.kind === "error" && (
              <div
                role="alert"
                className="border-destructive/40 bg-destructive/10 text-destructive flex items-center gap-2 rounded-lg border p-3.5 text-sm"
              >
                <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
                {state.message}
              </div>
            )}
            <page.fields email={email ?? accountEmail} edit={setEmail} />
            <div className="flex flex-col sm:flex-row sm:justify-end">
              <button
                type="submit"
                className={cn(
                  buttonVariants({ variant: "default", size: "lg" }),
                  "w-full sm:w-auto",
                )}
              >
                {state.kind === "pending" ? (
                  <>
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                    {page.pending}
                  </>
                ) : (
                  <>
                    <Send aria-hidden="true" className="size-4" />
                    {page.action}
                  </>
                )}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </>
  );
}
