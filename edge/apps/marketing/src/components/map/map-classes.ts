export function classes(...list: (string | false | null | undefined)[]): string {
  return list.filter(Boolean).join(" ");
}

export function mapButton(variant: "outline" | "ghost", placement: string): string {
  const base =
    "board-step inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border text-sm font-medium active:translate-y-px disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

  return classes(
    base,
    variant === "outline"
      ? "border-border bg-background text-foreground hover:bg-muted dark:border-input dark:bg-input/30 dark:hover:bg-input/50"
      : "border-transparent hover:bg-muted hover:text-foreground",
    placement,
  );
}
