export function classes(...list: (string | false | null | undefined)[]): string {
  return list.filter(Boolean).join(" ");
}

export function mapButton(variant: "outline" | "ghost", placement: string): string {
  const base =
    "board-step inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border text-sm font-medium active:translate-y-px disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0 outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-focus";

  return classes(
    base,
    variant === "outline"
      ? "border-rule-strong text-ink hover:border-ink"
      : "border-transparent hover:bg-accent hover:text-accent-foreground",
    placement,
  );
}
