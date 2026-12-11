export function inventoryTableSections(table: string) {
  if (/<table\b/i.test(table)) throw new Error("Nested inventory table");
  const outside = table.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

  if (/<\/?(?:tr|td|th)\b/i.test(outside))
    throw new Error("Inventory cells outside the header/body contract");

  const section = (name: "thead" | "tbody") => {
    const matches = [
      ...table.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "gi")),
    ];

    const content = matches[0]?.[1];

    if (
      matches.length !== 1 ||
      content === undefined ||
      [...table.matchAll(new RegExp(`<\\/?${name}\\b`, "gi"))].length !== 2
    )
      throw new Error(`Expected one complete inventory ${name}`);

    return content;
  };

  return { head: section("thead"), body: section("tbody") };
}
