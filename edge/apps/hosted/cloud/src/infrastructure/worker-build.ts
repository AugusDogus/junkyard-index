import type { WorkerProps } from "alchemy/Cloudflare";

// These catch something large that slips in by accident. They are not a target: Cloudflare allows
// far more, so raise one a little when a change needs the room.
export const accountUploadBudget = 1_550_000;
export const apiUploadBudget = 1_275_000;
export const dashboardUploadBudget = 4_300_000;
export const marketingUploadBudget = 1_900_000;
export const ogImageUploadBudget = 3_200_000;

export const marketingCompatibility = {
  date: "2026-09-08",
  flags: ["nodejs_compat", "no_brotli_content_encoding"],
};

// Vite builds the Astro site during deployment. None of the Workers loads a build tool.
export const workerBuild = {
  input: { external: ["vite", "lightningcss", "fsevents"] },
} satisfies NonNullable<WorkerProps["build"]>;

// Without original function names. Nothing reads them but debug text, and source maps keep them.
export const accountBuild: NonNullable<WorkerProps["build"]> = {
  ...workerBuild,
  output: { keepNames: false },
};

export const apiBuild: NonNullable<WorkerProps["build"]> = { ...accountBuild };

export const marketingBuild: NonNullable<WorkerProps["build"]> = {
  ...workerBuild,
  output: { strictExecutionOrder: false, keepNames: false, sourcemap: "hidden" },
};

export const ogImageBuild: NonNullable<WorkerProps["build"]> = {
  ...marketingBuild,
};

export const dashboardBuild: NonNullable<WorkerProps["build"]> = {
  ...workerBuild,
  output: {
    ...marketingBuild.output,
    entryFileNames: "dashboard-[name].js",
    chunkFileNames: "dashboard-[name]-[hash].js",
    codeSplitting: {
      groups: [
        { name: "effect", test: "/node_modules/effect/", priority: 1 },
        { name: "dashboard", test: "/web/dist/server/" },
      ],
    },
  },
};
