import { Option, Schema } from "effect";

const SessionUser = Schema.Struct({
  email: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  image: Schema.optional(Schema.NullOr(Schema.String)),
});

const SessionPayload = Schema.NullOr(
  Schema.Struct({
    user: SessionUser,
  }),
);

const ManageableBilling = Schema.Literals(["active-lite", "active-full", "needs_attention"]);

export interface SessionAccount {
  readonly name: string | null;
  readonly email: string;
  readonly image: string | null;
}

const decodeSession = Schema.decodeUnknownOption(SessionPayload);
const decodeManageable = Schema.decodeUnknownOption(ManageableBilling);

export function accountInitials(account: SessionAccount): string {
  const name = account.name?.trim();

  if (name) {
    const parts = name
      .split(/\s+/u)
      .map((part) => part[0] ?? "")
      .join("")
      .toUpperCase()
      .slice(0, 2);

    if (parts) return parts;
  }

  return account.email[0]?.toUpperCase() ?? "U";
}

export async function readSessionAccount(signal?: AbortSignal): Promise<SessionAccount | null> {
  try {
    const response = await fetch("/api/auth/get-session", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      ...(signal ? { signal } : undefined),
    });

    if (!response.ok) return null;

    const decoded = decodeSession(await response.json());

    if (Option.isNone(decoded) || decoded.value === null) return null;

    const { user } = decoded.value;
    const image = user.image?.trim() ?? null;

    return {
      name: user.name?.trim() || null,
      email: user.email,
      image: image && (image.startsWith("https://") || image.startsWith("http://")) ? image : null,
    };
  } catch {
    return null;
  }
}

export async function readHasManageableSubscription(signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch("/api/dashboard/billing-overview", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      ...(signal ? { signal } : undefined),
    });

    if (!response.ok) return false;

    return Option.isSome(decodeManageable(await response.json()));
  } catch {
    return false;
  }
}

export type ThemeChoice = "light" | "dark" | "system";

export function readThemeChoice(): ThemeChoice {
  try {
    const stored = window.localStorage.getItem("theme");

    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // Ignore storage errors.
  }

  return "system";
}

export function applyThemeChoice(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem("theme", choice);
  } catch {
    // Ignore storage errors.
  }

  const dark =
    choice === "dark" ||
    (choice === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  document.documentElement.classList.toggle("dark", dark);
}

export async function signOutAccount(): Promise<void> {
  try {
    await fetch("/api/auth/sign-out", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  } finally {
    window.location.assign("/");
  }
}
