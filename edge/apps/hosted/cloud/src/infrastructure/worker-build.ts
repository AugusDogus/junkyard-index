import type { WorkerProps } from "alchemy/Cloudflare";

export const marketingUploadBudget = 1_000_000;

export const marketingCompatibility = {
  date: "2026-09-08",
  flags: ["nodejs_compat", "no_brotli_content_encoding"],
};

// Vite builds the Astro site during deployment. None of the Workers loads a build tool.
export const workerBuild = {
  input: { external: ["vite", "lightningcss", "fsevents"] },
} satisfies NonNullable<WorkerProps["build"]>;

export const marketingBuild: NonNullable<WorkerProps["build"]> = {
  ...workerBuild,
  output: { strictExecutionOrder: false, keepNames: false, sourcemap: "hidden" },
};
