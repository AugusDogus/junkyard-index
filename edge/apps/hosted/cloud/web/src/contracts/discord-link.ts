const page = "/settings/notifications";

const failures = new Map([
  [
    "account_already_linked_to_different_user",
    "That Discord account is already linked to a different Junkyard Index account, so nothing was changed. Switch to another Discord account and try again, or use Discord alerts from the Junkyard Index account it is linked to.",
  ],
  ["access_denied", "Discord was not connected because the request was cancelled."],
  [
    "unable_to_link_account",
    "Discord could not be connected. Check that your email is verified on Discord and that you are still signed in here, then try again.",
  ],
]);

// Better Auth returns a refused link to errorCallbackURL with an `error` code.
function failure(search: string) {
  const code = new URLSearchParams(search).get("error");

  if (code === null) return null;

  return (
    failures.get(code) ??
    "Discord could not be connected and nothing was changed. Please try again."
  );
}

export const DiscordLink = {
  endpoint: "/api/auth/link-social",
  request: { provider: "discord", callbackURL: page, errorCallbackURL: page },
  failure,
} as const;
