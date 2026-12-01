import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export async function checkStrickerWorkerd(
  scratch: string,
  compatibility: { date: string; flags: string[] },
) {
  const driver = `
import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { StrickerSlot, StrickerCanaryRun } from "./canary.js";
export default {
  async test(_controller, env) {
    if (!(StrickerSlot.prototype instanceof DurableObject) ||
        !(StrickerCanaryRun.prototype instanceof WorkflowEntrypoint)) {
      throw new Error("Canary bundle is missing a Durable Object or Workflow export.");
    }
    for (const [method, path] of [["GET", "/"], ["POST", "/verify"], ["POST", "/workflows/run"]]) {
      const response = await env.CANARY.fetch("https://synthetic.invalid" + path, { method });
      if (response.status !== 404 || await response.text() !== "")
        throw new Error(method + " " + path + " expected empty HTTP 404, received " + response.status);
    }
  }
};`;

  const runtimeSettings = `compatibilityDate = ${JSON.stringify(compatibility.date)}, compatibilityFlags = [${compatibility.flags.map((f) => JSON.stringify(f)).join(",")}]`;

  // Standalone workerd has no Workflows control plane. The empty binding lets the
  // private Worker initialize and makes any attempted workflow method call fail.
  const config = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (services = [
  (name="canary",worker=(${runtimeSettings}, modules=[(name="canary.js",esModule=embed "canary.js")],
    bindings=[(name="StrickerSlot",durableObjectNamespace="StrickerSlot"),(name="StrickerCanaryRun",json="{}")],
    durableObjectNamespaces=[(className="StrickerSlot",uniqueKey="private-canary-slot")],durableObjectStorage=(inMemory=void))),
  (name="judge",worker=(${runtimeSettings}, modules=[(name="judge.js",esModule=embed "judge.js"),(name="canary.js",esModule=embed "canary.js")],
    bindings=[(name="CANARY",service="canary")]))
]);`;

  await writeFile(join(scratch, "judge.js"), driver);
  await writeFile(join(scratch, "config.capnp"), config);
  const alchemy = dirname(fileURLToPath(import.meta.resolve("alchemy")));
  const runtime = dirname(Bun.resolveSync("@alchemy.run/cloudflare-runtime/core", alchemy));
  const workerd = join(dirname(Bun.resolveSync("workerd", runtime)), "../bin/workerd");
  execFileSync(workerd, ["test", "--experimental", "config.capnp", "judge"], {
    cwd: scratch,
    stdio: "inherit",
    timeout: 30_000,
  });
}
