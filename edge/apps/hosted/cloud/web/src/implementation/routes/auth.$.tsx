import { createFileRoute, useRouterState } from "@tanstack/react-router";
import { AuthPage } from "../../contracts/auth-page.ts";
import { AuthScreen } from "../auth/auth-screen.tsx";
import { authHead } from "../auth/metadata.ts";

export const Route = createFileRoute("/auth/$")({
  head: ({ match }) => authHead(AuthPage.fromPath(match.pathname) ?? "sign-in"),
  component: AuthRoute,
});

function AuthRoute() {
  const location = useRouterState({ select: (state) => state.location });
  const page = AuthPage.fromPath(location.pathname) ?? "sign-in";

  return <AuthScreen key={page + location.searchStr} page={page} search={location.searchStr} />;
}
