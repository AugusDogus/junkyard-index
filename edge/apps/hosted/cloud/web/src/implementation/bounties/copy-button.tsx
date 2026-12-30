import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/** Copies text. Where the browser blocks that, `selectText` marks it so the person can copy it by hand. */
export function CopyButton({
  text,
  label,
  what,
  selectText,
}: {
  readonly text: string;
  readonly label: string;
  /** Names the text in the messages, as in "address". */
  readonly what: string;
  readonly selectText: () => void;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    if (timer.current !== null) clearTimeout(timer.current);

    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
      timer.current = setTimeout(() => setState("idle"), 2000);
    } catch {
      selectText();
      setState("failed");
    }
  };

  const messages = {
    idle: "",
    copied: `Copied the ${what}`,
    failed: `Your browser blocked copying. The ${what} is selected, so you can copy it yourself.`,
  } as const;

  return (
    <>
      <button
        type="button"
        className="bounties-btn bounties-btn-touch copy-button"
        onClick={() => void copy()}
      >
        {state === "copied" ? (
          <Check aria-hidden="true" className="size-4" />
        ) : (
          <Copy aria-hidden="true" className="size-4" />
        )}
        {state === "copied" ? "Copied" : label}
      </button>
      <span role="status" className={state === "failed" ? "handoff-note" : "sr-only"}>
        {messages[state]}
      </span>
    </>
  );
}
