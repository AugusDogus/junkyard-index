import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";

export function resolveBillingReturnLocation(
  paid: boolean | null,
  rawReturnTo: string | null | undefined,
): string {
  const validatedReturn = AuthPage.safeCheckoutReturn(rawReturnTo);

  const returnCallback = validatedReturn
    ? "/api/dashboard/billing-return?returnTo=" + encodeURIComponent(validatedReturn)
    : "/api/dashboard/billing-return";

  if (paid === null) return AuthPage.href("sign-in", returnCallback);

  return paid ? AuthPage.postCheckoutDestination(validatedReturn) : "/settings/searches";
}
