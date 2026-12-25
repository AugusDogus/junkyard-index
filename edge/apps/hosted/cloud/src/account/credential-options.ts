import type { BetterAuthOptions } from "better-auth";
import { APIError, getOAuthState } from "better-auth/api";
import { Predicate } from "effect";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";

interface CredentialServices {
  readonly sendReset: (email: string, url: string) => Promise<void>;
  readonly recordDiscord: (userId: string, discordId: string) => Promise<void>;
  readonly discord: { readonly clientId: string; readonly clientSecret: string };
}

// The private Account Worker only reads sessions. Mount these options with
// its writable adapter, mail delivery and billing plugin at cutover.
export function credentialOptions(services: CredentialServices) {
  return {
    user: {
      fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
      additionalFields: {
        termsAcceptedAt: {
          fieldName: "terms_accepted_at",
          type: "date",
          required: false,
          input: false,
          returned: false,
        },
        termsVersion: {
          fieldName: "terms_version",
          type: "string",
          // Discord supplies consent through OAuth state. The create hook
          // requires the current version from either flow before inserting.
          required: false,
          input: true,
          returned: false,
        },
      },
    },
    session: {
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        userId: "user_id",
      },
    },
    account: {
      fields: {
        accountId: "account_id",
        providerId: "provider_id",
        userId: "user_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      // Only the signed-in link flow reads this. Sign-in still links by its own verified-email rules.
      accountLinking: { allowDifferentEmails: true },
    },
    verification: {
      fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
    },
    emailAndPassword: {
      enabled: true,
      sendResetPassword: ({ user, url }) => services.sendReset(user.email, url),
    },
    socialProviders: {
      discord: {
        ...services.discord,
        disableImplicitSignUp: true,
        overrideUserInfoOnSignIn: true,
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (
              !Predicate.hasProperty(user, "termsVersion") ||
              user.termsVersion !== AuthPage.termsVersion
            ) {
              const state = await getOAuthState();

              if (
                !Predicate.hasProperty(state, "termsVersion") ||
                state.termsVersion !== AuthPage.termsVersion
              )
                throw new APIError("BAD_REQUEST", {
                  message: "You must accept the current Terms of Service.",
                });
            }

            return {
              data: { ...user, termsAcceptedAt: new Date(), termsVersion: AuthPage.termsVersion },
            };
          },
        },
        update: {
          before: async (user) => {
            if (
              Predicate.hasProperty(user, "termsVersion") ||
              Predicate.hasProperty(user, "termsAcceptedAt")
            )
              throw new APIError("BAD_REQUEST", {
                message: "Terms acceptance records cannot be changed.",
              });

            // A Discord sign-in refreshes the name and avatar. A linked Discord account may use
            // another email, which must not replace the one used for password sign-in and alerts.
            if (Predicate.hasProperty(user, "email"))
              return { data: { ...user, email: undefined, emailVerified: undefined } };
          },
        },
      },
      account: {
        create: {
          after: async (account) => {
            if (account.providerId === "discord" && account.accountId)
              await services.recordDiscord(account.userId, account.accountId);
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
}
