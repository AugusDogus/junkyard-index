import { expect, test } from "bun:test";

/**
 * The callout's links with their prefetch setting, in a child process with
 * next/link mocked so the mock stays out of other test files.
 */
async function calloutLinkPrefetch(): Promise<unknown> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import { mock } from "bun:test";
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      const links = [];
      mock.module("next/link", () => ({
        default: ({ href, prefetch, children }) => {
          links.push({ href, prefetch: prefetch ?? "default" });
          return createElement("a", { href }, children);
        },
      }));
      const { AlertsCallout } = await import(${JSON.stringify(new URL("./AlertsCallout.tsx", import.meta.url).pathname)});
      renderToStaticMarkup(
        createElement(AlertsCallout, { subject: "a matching vehicle shows up", sourcePage: "model" }),
      );
      process.stdout.write(JSON.stringify(Object.fromEntries(links.map((link) => [link.href, link.prefetch]))) + "\\n");
    `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${errors}`);
  const parsed: unknown = JSON.parse(output.trim().split("\n").at(-1) ?? "");
  return parsed;
}

test("the search link doesn't prefetch the search page, which renders on every request", async () => {
  // Every yard and model page shows this callout, and a rendering crawler's
  // browser prefetched /search from each one it loaded.
  expect(await calloutLinkPrefetch()).toEqual({
    "/pricing": "default",
    "/search": false,
  });
});
