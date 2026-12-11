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
    builtInModules: { add: ["bun", "cloudflare:workers"] },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["bun", "import", "default"],
    },
    doNotFollow: {
      path: "^\\.\\./|(^|/)(node_modules|dist|\\.generated|\\.astro|\\.agents|\\.alchemy|tools/oxlint/anti-slop)/",
    },
  },
};
