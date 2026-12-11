import { Result, Schema } from "effect";

export type FormKind = "contact" | "request-yard";

const accepted = {
  contact: Schema.Struct({ success: Schema.Literal(true) }),
  "request-yard": Schema.Struct({ id: Schema.String.check(Schema.isUUID(4)) }),
};

const serviceError = Schema.Struct({ error: Schema.NonEmptyString });
const prefill = Schema.Struct({ email: Schema.NullOr(Schema.String) });

export async function loadAccountEmail(signal: AbortSignal) {
  const response = await fetch("/api/forms/email", {
    signal,
    credentials: "same-origin",
    cache: "no-store",
  });

  if (!response.ok) return null;
  const result = Schema.decodeUnknownResult(prefill)(await response.json());

  return Result.isSuccess(result) ? result.success.email : null;
}

const textField = (form: FormData, key: string) => {
  const value = form.get(key);

  return Schema.is(Schema.String)(value) ? value : "";
};

export async function submit(kind: FormKind, form: FormData) {
  const email = textField(form, "email");

  const body =
    kind === "contact"
      ? { name: textField(form, "name"), email, message: textField(form, "message") }
      : {
          yardName: textField(form, "yardName"),
          website: textField(form, "website").trim() || undefined,
          requesterEmail: email.trim() || undefined,
        };

  const fallback =
    kind === "contact"
      ? "Failed to send message. Please try again."
      : "Failed to submit request. Please try again.";

  try {
    const response = await fetch("/api/" + kind, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const wire: unknown = await response.json();

    if (response.ok && Schema.is(accepted[kind])(wire)) return { kind: "success" } as const;
    const error = Schema.decodeUnknownResult(serviceError)(wire);

    return {
      kind: "error",
      message: Result.isSuccess(error) ? error.success.error : fallback,
    } as const;
  } catch {
    return { kind: "error", message: fallback } as const;
  }
}
