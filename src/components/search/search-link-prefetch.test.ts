import { expect, test } from "bun:test";
import { join } from "node:path";
import ts from "typescript";

/** Whether an href expression names a /search URL: a literal or template
 * starting with /search, or a buildSearchUrl call, anywhere inside it. */
function targetsSearch(node: ts.Node): boolean {
  if (
    (ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node)) &&
    /^\/search(?:[?#]|$)/.test(node.text)
  )
    return true;
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "buildSearchUrl"
  )
    return true;
  return ts.forEachChild(node, targetsSearch) ?? false;
}

function attribute(element: ts.JsxAttributes, name: string) {
  return element.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

// /search renders on every request, and for a signed-in visitor asking for
// results it searches Algolia on the server (see SearchServerRender). A
// prefetch from a link in view spends that render, and maybe a search from
// the shared quota, on a page the visitor may never open.
test("links to /search do not prefetch it", async () => {
  const root = join(import.meta.dir, "../../..");
  const prefetching: string[] = [];
  let scanned = 0;
  for await (const file of new Bun.Glob("src/**/*.tsx").scan(root)) {
    // Emails link with plain anchors in another app's inbox.
    if (file.includes(".test.") || file.startsWith("src/emails/")) continue;
    scanned += 1;
    const source = ts.createSourceFile(
      file,
      await Bun.file(join(root, file)).text(),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node): void => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        /^[A-Z]/.test(node.tagName.getText())
      ) {
        const href = attribute(node.attributes, "href")?.initializer;
        const prefetch = attribute(node.attributes, "prefetch")?.initializer;
        if (href && targetsSearch(href) && prefetch?.getText() !== "{false}") {
          const { line } = source.getLineAndCharacterOfPosition(
            node.getStart(),
          );
          prefetching.push(`${file}:${line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(scanned).toBeGreaterThan(100);
  expect(prefetching).toEqual([]);
});
