import { expect, test } from "bun:test";

// The module keeps the client and queue at module scope and needs a window,
// so run it in its own process with posthog-js mocked.
function run(script: string): string[] {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--eval",
      `
    import { mock } from "bun:test";
    globalThis.window = globalThis;
    mock.module("posthog-js", () => {
      console.log("loaded");
      return {
        default: {
          init: () => {},
          capture: (event) => console.log("captured " + event),
        },
      };
    });
    const { Analytics } = await import("./analytics");
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    ${script}
  `,
    ],
    { cwd: import.meta.dir },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim().split("\n").filter(Boolean);
}

test("a deferred event waits for analytics to load and does not load it", () => {
  expect(
    run(`
    Analytics.captureDeferred("early", {});
    await settle();
    console.log("idle");
    Analytics.capture("later", {});
    await settle();
  `),
  ).toEqual(["idle", "loaded", "captured early", "captured later"]);
});

test("a deferred event is sent at once when analytics has loaded", () => {
  expect(
    run(`
    Analytics.capture("first", {});
    await settle();
    Analytics.captureDeferred("next", {});
  `),
  ).toEqual(["loaded", "captured first", "captured next"]);
});
