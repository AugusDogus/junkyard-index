import * as Command from "alchemy/Command";

export const marketingSite = Command.Build("Site", {
  cwd: "../../marketing",
  command: "bun run build",
  outdir: "dist",
});
