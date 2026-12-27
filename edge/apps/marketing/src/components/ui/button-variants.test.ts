import { expect, test } from "bun:test";
import { buttonVariants } from "./button-variants.ts";

function tokens(className: string): ReadonlyArray<string> {
  return className.trim().split(/\s+/u);
}

test("outline button variants omit border-transparent and keep light and dark border tokens", () => {
  for (const className of [
    buttonVariants({ variant: "outline" }),
    buttonVariants({ variant: "outline", size: "lg" }),
  ]) {
    const classes = tokens(className);
    expect(classes).toContain("border");
    expect(classes).toContain("border-border");
    expect(classes).toContain("dark:border-input");
    expect(classes).not.toContain("border-transparent");
  }
});

test("non-outline button variants keep border-transparent", () => {
  const nonOutlineVariants = ["default", "secondary", "ghost", "destructive", "link"] as const;

  expect(tokens(buttonVariants())).toContain("border-transparent");

  for (const variant of nonOutlineVariants) {
    const classes = tokens(buttonVariants({ variant }));
    expect(classes).toContain("border");
    expect(classes).toContain("border-transparent");
  }
});
