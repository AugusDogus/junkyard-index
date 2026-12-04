// Require the parser up front. Dependency-cruiser silently skips TS if it cannot load one.
require("@swc/core");

module.exports = {
  forbidden: [
    { name: "resolve-local-imports", severity: "error", from: {}, to: { couldNotResolve: true } },
    { name: "stay-in-edge-workspace", severity: "error", from: {}, to: { path: "^\\.\\./" } },
    {
      name: "packages-do-not-import-apps",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "client-does-not-import-workers",
      severity: "error",
      from: { path: "^apps/(marketing/|hosted/(web/|cloud/web/))" },
      to: { path: "^apps/hosted/(server/|cloud/(?!web/))" },
    },
  ],
  options: {
    // TypeScript 7.0 lacks the compiler API dependency-cruiser needs to scan .ts files.
    parser: "swc",
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["bun", "import", "default"],
    },
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(node_modules|dist|\\.agents|\\.alchemy|tools/oxlint/anti-slop)/" },
  },
};
