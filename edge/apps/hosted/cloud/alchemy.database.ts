import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { Config, Effect, FileSystem, Option, Path } from "effect";

export const databaseConnection = Effect.gen(function* () {
  if (globalThis.__ALCHEMY_RUNTIME__)
    return yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection");

  const sharedCertId = yield* Config.option(Config.NonEmptyString("PG_MTLS_CERTIFICATE_ID"));

  const caCertificateId = Option.isSome(sharedCertId)
    ? sharedCertId.value
    : yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const pem = yield* path.fromFileUrl(
          new URL("./certificates/isrg-root-x1.pem", import.meta.url),
        );

        const authority = yield* Cloudflare.MtlsCertificate.MtlsCertificate("DatabaseAuthority", {
          ca: true,
          certificates: yield* fs.readFileString(pem),
        }).pipe(retain());

        return authority.mtlsCertificateId;
      });

  return yield* Cloudflare.Hyperdrive.Connection("DatabaseConnection", {
    origin: {
      scheme: "postgresql",
      host: yield* Config.String("PG_ORIGIN_HOST"),
      port: 6432,
      database: yield* Config.String("PG_ORIGIN_DATABASE"),
      user: yield* Config.String("PG_ORIGIN_USER"),
      password: yield* Config.Redacted("PG_ORIGIN_PASSWORD"),
    },
    caching: { disabled: true },
    mtls: { sslmode: "verify-full", caCertificateId },
    originConnectionLimit: 10,
  });
}).pipe(Effect.orDie);
