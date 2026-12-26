import { cn } from "cn";

export function FreshnessBadge({
  label,
  wrap = false,
  className,
}: {
  readonly label: string;
  readonly wrap?: boolean;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border border-[oklch(0.666_0.179_58.318/32%)] bg-[oklch(0.962_0.059_95.617)] text-xs font-medium text-[oklch(0.473_0.137_46.201)] dark:border-[oklch(0.769_0.188_70.08/32%)] dark:bg-[oklch(0.769_0.188_70.08/15%)] dark:text-[oklch(0.879_0.169_91.605)]",
        wrap
          ? "min-h-5.5 gap-1.5 px-2.5 py-0.5 leading-snug text-pretty"
          : "h-5.5 gap-1 px-2 leading-none whitespace-nowrap",
        className,
      )}
    >
      <svg
        aria-hidden="true"
        className="size-3 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="10" />
        <polyline points="12 6 12 12 16 14" />
      </svg>
      <span>{label}</span>
    </span>
  );
}
