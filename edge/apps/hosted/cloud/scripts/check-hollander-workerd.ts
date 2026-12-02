import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export async function checkHollanderWorkerd(
  scratch: string,
  compatibility: { date: string; flags: string[] },
) {
  const judge = `
import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { HollanderCardSlot, HollanderDaily } from "./daily.js";
export default {
  async test(_,env) {
    if (!(HollanderCardSlot.prototype instanceof DurableObject) || !(HollanderDaily.prototype instanceof WorkflowEntrypoint))
      throw new Error("Hollander parser lost its native namespace or workflow export.");
    for(const [method,path] of [["GET","/"],["POST","/v1/strickerauto/card"],["POST","/workflows/run"]]) {
      const response=await env.PARSER.fetch("https://offline.invalid"+path,{method});
      if (response.status!==404 || await response.text()!=="") throw new Error(method+" "+path+" exposed a public endpoint.");
    }
  }
};`;

  const settings = `compatibilityDate=${JSON.stringify(compatibility.date)},compatibilityFlags=[${compatibility.flags.map((f) => JSON.stringify(f)).join(",")}]`;

  // Empty data bindings allow startup. Using any binding from the HTTP handler fails this probe.
  const config = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (services=[
  (name="internet",network=(allow=[])),
  (name="parser",worker=(${settings},modules=[(name="daily.js",esModule=embed "daily.js")],
    bindings=[(name="HollanderCardSlot",durableObjectNamespace="HollanderCardSlot"),(name="HollanderDaily",json="{}"),(name="CrawlReceipts",json="{}"),(name="DatabaseConnection",json="{}")],
    durableObjectNamespaces=[(className="HollanderCardSlot",uniqueKey="offline-private-slot")],durableObjectStorage=(inMemory=void))),
  (name="judge",worker=(${settings},modules=[(name="judge.js",esModule=embed "judge.js"),(name="daily.js",esModule=embed "daily.js")],
    bindings=[(name="PARSER",service="parser")]))
]);`;

  await writeFile(join(scratch, "judge.js"), judge);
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
