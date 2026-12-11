import { Config, Effect, Redacted } from "effect";
import { hasOracleAccess } from "../infrastructure/oracle-access.ts";

export const inboxKeyName = "PARALLEL_ALERT_TEST_INBOX_KEY";
export const inboxKey = Config.option(Config.Redacted(inboxKeyName));
export const inboxCronEnabledName = "PARALLEL_ALERT_TEST_INBOX_CRON_ENABLED";

export const inboxCronEnabled = Config.Boolean(inboxCronEnabledName).pipe(
  Config.withDefault(false),
);

export const validInboxKey = (secret: Redacted.Redacted<string>) => {
  const key = Redacted.value(secret);

  return hasOracleAccess("Bearer " + key).pipe(
    Effect.map((matchesOracle) => /^[a-f0-9]{64}$/u.test(key) && !matchesOracle),
  );
};
