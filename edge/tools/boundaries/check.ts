import { globSync } from "node:fs";
import { sep } from "node:path";
import { cruise, format } from "dependency-cruiser";
import extractOptions from "dependency-cruiser/config-utl/extract-depcruise-options";

const options = await extractOptions("./.dependency-cruiser.cjs");

const expected = globSync("{apps,packages,scripts}/**/*.{ts,tsx,mts,cts}", {
  exclude: ["**/node_modules", "**/dist"],
}).map((file) => file.split(sep).join("/"));

// A package can export a declaration and a different executable for the same import.
for (const check of [
  options,
  {
    ...options,
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      ...options.enhancedResolveOptions,
      conditionNames: [...(options.enhancedResolveOptions?.conditionNames ?? []), "types"],
    },
  },
]) {
  console.log(
    check.tsPreCompilationDeps ? "Checking source and type imports" : "Checking runtime imports",
  );
  const { output } = await cruise(["."], check);

  // The library types its graph and text reporters as a union.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (typeof output === "string") throw new Error("Expected the dependency-cruiser module graph.");

  const report = await format(output, { outputType: "err" });
  process.stdout.write(String(report.output));

  if (report.exitCode !== 0) process.exitCode = 1;

  const sources = new Set(
    output.modules.flatMap((module) =>
      module.followable === false || module.matchesDoNotFollow ? [] : [module.source],
    ),
  );

  const missing = expected.filter((file) => !sources.has(file));

  if (expected.length === 0 || missing.length > 0) {
    console.error(
      "Incomplete boundary check. Verify TypeScript parser support and source exclusions.",
      expected.length === 0 ? "No TypeScript sources found." : "\n" + missing.join("\n"),
    );
    process.exitCode = 1;
  }
}
