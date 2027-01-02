import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { HttpServerResponse } from "effect/http";

const returnPath = "/api/dashboard/billing-return";
const returnCookie = "__Secure-jyi-checkout-return";

// Stripe rejects a reused idempotency key when any parameter differs, so checkout URLs
// cannot carry the return path. Every checkout replaces this cookie, which outlives
// the one-hour Stripe session.
export const rememberCheckoutReturn = (
  response: HttpServerResponse.HttpServerResponse,
  rawReturnTo: string | null | undefined,
) => {
  const validatedReturn = AuthPage.safeCheckoutReturn(rawReturnTo);

  return HttpServerResponse.setCookie(response, returnCookie, validatedReturn ?? "", {
    path: returnPath,
    maxAge: validatedReturn ? "2 hours" : 0,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
  });
};

// Checkouts opened before the cookie existed still carry returnTo in their URL.
export const checkoutReturnTo = (
  params: URLSearchParams,
  cookies: Readonly<Record<string, string>>,
) => params.get("returnTo") ?? cookies[returnCookie];

export function resolveBillingReturnLocation(
  paid: boolean | "prepaid-refused" | null,
  rawReturnTo: string | null | undefined,
): string {
  const validatedReturn = AuthPage.safeCheckoutReturn(rawReturnTo);

  const returnCallback = validatedReturn
    ? returnPath + "?returnTo=" + encodeURIComponent(validatedReturn)
    : returnPath;

  if (paid === null) return AuthPage.href("sign-in", returnCallback);

  if (paid === "prepaid-refused")
    return (
      AuthPage.subscribeHref({ tier: "full", interval: "monthly", returnTo: validatedReturn }) +
      "&declined=prepaid"
    );

  return paid ? AuthPage.postCheckoutDestination(validatedReturn) : "/settings/searches";
}
