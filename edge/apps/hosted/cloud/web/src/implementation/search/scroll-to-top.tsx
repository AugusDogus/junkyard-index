import { useAtom } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

const aboveFold = Atom.make(false);

export function ScrollToTop() {
  const [visible, setVisible] = useAtom(aboveFold);

  useEffect(() => {
    const onScroll = () => setVisible(window.scrollY > 300);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });

    return () => window.removeEventListener("scroll", onScroll);
  }, [setVisible]);

  return visible ? (
    <button
      type="button"
      aria-label="Scroll to top"
      className="bg-paper-3 text-ink border-rule fixed right-6 bottom-6 z-50 grid h-10 w-10 place-items-center rounded-full border shadow-lg"
      onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
    >
      <svg
        viewBox="0 0 24 24"
        width="20"
        height="20"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="M12 19V5m-7 7 7-7 7 7" />
      </svg>
    </button>
  ) : null;
}
