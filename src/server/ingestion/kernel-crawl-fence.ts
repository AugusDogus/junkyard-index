import { strToU8, zipSync } from "fflate";

const resourceTypes = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other",
];

const manifest = {
  manifest_version: 3,
  name: "Junkyard Index crawl fence",
  version: "1.0",
  permissions: ["declarativeNetRequest"],
  declarative_net_request: {
    rule_resources: [{ id: "crawl_fence", enabled: true, path: "rules.json" }],
  },
};

/** Activate an extension in the session's Chromium profile. Its block rules
 * cover new tabs and workers as well as requests from the caller's page. */
export function kernelCrawlFenceForm(hosts: ReadonlySet<string>) {
  const rules = [...hosts].map((host, index) => {
    const domain = host.replaceAll(".", "[.]");
    return {
      id: index + 1,
      priority: 1,
      action: { type: "block" },
      condition: {
        regexFilter:
          "^(https?|wss?)://([^/?#@]*@)?" + domain + "[.]?(:[0-9]+)?([/?#]|$)",
        resourceTypes,
      },
    };
  });
  const zip = zipSync({
    "manifest.json": strToU8(JSON.stringify(manifest)),
    "rules.json": strToU8(JSON.stringify(rules)),
  });
  const form = new FormData();
  // The Kernel CLI encodes extension array entries as dot-indexed fields.
  form.set("extensions.0.name", "jyi-crawl-fence");
  form.set(
    "extensions.0.zip_file",
    new Blob([new Uint8Array(zip)], { type: "application/zip" }),
    "jyi-crawl-fence.zip",
  );
  return form;
}
