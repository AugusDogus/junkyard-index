import { Config, Effect, Option } from "effect";
import { join } from "node:path";

/** Pass the Boat-built entry and its companion modules to the native Worker provider. */
export const workerArtifact = (resource: string, entry: string, globs = ["*.js", "*.js.map"]) =>
  Config.NonEmptyString("JUNKYARD_" + resource + "_ARTIFACT_DIR").pipe(
    Config.option,
    Effect.map(
      Option.match({
        onNone: () => ({}),
        onSome: (directory) => ({
          main: join(directory, entry),
          bundle: false,
          rules: [{ globs }],
        }),
      }),
    ),
  );
