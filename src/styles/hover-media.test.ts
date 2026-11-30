import { expect, test } from "bun:test";
import tailwind from "@tailwindcss/postcss";
import postcss, { AtRule, Rule, type Node } from "postcss";

// iOS Safari keeps :hover on a tapped element until the next tap, so hover
// styles must only apply where the primary pointer can hover.
const HOVER = /(?<!\\):hover\b/;

function ancestors(node: Node): Node[] {
  const chain: Node[] = [];
  for (let parent = node.parent; parent; parent = parent.parent)
    chain.push(parent);
  return chain;
}

function unguardedHoverSelectors(css: string): string[] {
  const found = new Set<string>();
  postcss.parse(css).walkDecls((declaration) => {
    const chain = ancestors(declaration);
    const guarded = chain.some(
      (node) =>
        node instanceof AtRule &&
        node.name === "media" &&
        node.params.includes("hover: hover"),
    );
    if (guarded) return;
    for (const node of chain)
      if (node instanceof Rule && HOVER.test(node.selector))
        found.add(node.selector);
  });
  return [...found];
}

test("every hover style applies only on devices that can hover", async () => {
  const globals = await postcss([tailwind()]).process(
    await Bun.file("src/styles/globals.css").text(),
    { from: "src/styles/globals.css" },
  );
  const sheets = [globals.css];
  for await (const path of new Bun.Glob("src/components/**/*.css").scan())
    sheets.push(await Bun.file(path).text());
  expect(sheets.length).toBeGreaterThan(2);
  expect(sheets.flatMap(unguardedHoverSelectors)).toEqual([]);
}, 30_000);
