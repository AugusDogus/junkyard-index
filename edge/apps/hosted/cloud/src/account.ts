import { RpcCallError } from "alchemy/Rpc";
import { Config, Effect, Schema } from "effect";
import { accountSession } from "./account/session.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { Account } from "./infrastructure/account-worker.ts";
import { marketingCompatibility, workerBuild } from "./infrastructure/worker-build.ts";

const keyName = "PARALLEL_AUTH_SECRET";

const signer = Config.Redacted(keyName).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(Schema.Redacted(Schema.String.check(Schema.isMinLength(32)))),
  ),
);

export default Account.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      workersDev: false,
      build: workerBuild,
      compatibility: marketingCompatibility,
      env: { [keyName]: yield* signer.pipe(Effect.orDie) },
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    return Account.of({
      viewer: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret).pipe(Effect.provide(database))),
          Effect.map((userId) => (userId === null ? "guest" : "account")),
          Effect.mapError(
            () =>
              new RpcCallError({
                method: "viewer",
                cause: "Account session verification unavailable.",
              }),
          ),
        ),
    });
  }),
);
