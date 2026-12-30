import {
  contactKindName,
  findContactDetails,
  removeContactDetails,
  type ContactKind,
  type ContactMatch,
} from "@junkyard-index/hosted-cloud-web/contact-details";
import { useEffect, useRef, useState } from "react";

/** Long enough that nobody is interrupted in the middle of a number. */
const PAUSE_MS = 700;

/** Tapping Submit leaves the field first. Showing the note at once would move the button from under the tap. */
const LEAVE_MS = 200;

const DETAILS_LATER = "once the payment is held";

const REASONS = {
  request: `Anyone can see this request. You and your puller see each other’s details ${DETAILS_LATER}.`,
  offer: `The buyer reads this before paying. You see each other’s details ${DETAILS_LATER}.`,
} as const;

interface Removal {
  readonly before: string;
  readonly after: string;
}

/**
 * Watches one public field for contact details. The note appears when the person pauses, leaves the field
 * or submits, and then stays until the details are gone, so it never flickers while they type.
 */
export function useContactGuard(
  id: string,
  value: string,
  setValue: (value: string) => void,
  options: { readonly attempted: boolean; readonly partNumber?: boolean },
) {
  const { attempted, partNumber = false } = options;
  const matches = findContactDetails(value, { partNumber });
  const found = matches.length > 0;
  const [noticed, setNoticed] = useState(false);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const leaving = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(leaving.current), []);

  useEffect(() => {
    if (!found) {
      setNoticed(false);

      return;
    }

    const timer = window.setTimeout(() => setNoticed(true), PAUSE_MS);

    return () => window.clearTimeout(timer);
  }, [found, value]);

  const shown = found && (noticed || attempted);
  const removed = removal !== null && removal.after === value ? removal : null;

  return {
    noteId: `${id}-contact`,
    found,
    matches: shown ? matches : [],
    removed,
    onBlur: () => {
      window.clearTimeout(leaving.current);

      if (found) leaving.current = window.setTimeout(() => setNoticed(true), LEAVE_MS);
    },
    remove: () => {
      const after = removeContactDetails(value, { partNumber });
      setRemoval({ before: value, after });
      setValue(after);
    },
    undo: () => {
      if (removed) setValue(removed.before);
      setNoticed(true);
      setRemoval(null);
    },
    /** For the field itself. */
    field: {
      "aria-invalid": shown || undefined,
      "aria-describedby": shown ? `${id}-contact` : undefined,
    },
  };
}

/** The check can be wrong, and the server refuses the same text, so each kind says how to reword it. */
const TIPS: Readonly<Record<ContactKind, string>> = {
  phone: "A part number? Write “part\u00a0#” in front of it.",
  email: "Not an email address? Write “at” instead of “@”.",
  link: "Not a way to reach you? Write only the site’s name.",
  handle: "Not a username? Write it without the “@”, “$” or colon.",
};

const tipsFor = (matches: readonly ContactMatch[]) => [
  ...new Set(matches.map(({ kind }) => TIPS[kind])),
];

type ContactGuard = ReturnType<typeof useContactGuard>;

function Found({ matches }: { readonly matches: readonly ContactMatch[] }) {
  const [first] = matches;

  if (!first) return null;

  const one = matches.length === 1;

  return (
    <strong>
      <span data-ph-mask="" className="ph-no-capture">
        {matches.map(({ text }) => text).join(" and ")}
      </span>{" "}
      {one ? `looks like ${contactKindName(first.kind)}` : "look like contact details"}
    </strong>
  );
}

/** Says what was found and why it cannot stay. One button takes it out and then puts it back. */
export function ContactNote({
  guard,
  audience,
}: {
  readonly guard: ContactGuard;
  readonly audience: keyof typeof REASONS;
}) {
  const { matches, removed } = guard;
  const shown = matches.length > 0;

  return (
    <div role="status" id={guard.noteId} className={shown || removed ? "contact-note" : "sr-only"}>
      {shown && (
        <p>
          <Found matches={matches} />. {REASONS[audience]}
        </p>
      )}
      {tipsFor(matches).map((tip) => (
        <p key={tip} className="text-muted-foreground">
          {tip}
        </p>
      ))}
      {!shown && removed && <p>Taken out. The rest of your text is unchanged.</p>}
      {(shown || removed) && (
        <button
          type="button"
          className="bounties-btn bounties-btn-touch"
          onClick={shown ? guard.remove : guard.undo}
        >
          {shown ? (matches.length === 1 ? "Take it out" : "Take them out") : "Undo"}
        </button>
      )}
    </div>
  );
}
