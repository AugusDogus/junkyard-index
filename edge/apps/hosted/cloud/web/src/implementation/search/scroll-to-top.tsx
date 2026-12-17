import { useAtom } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { ArrowUp } from "lucide-react";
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
      className="bg-background text-foreground hover:bg-muted fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))] z-40 grid size-10 place-items-center rounded-full border shadow-md transition-colors"
      onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
    >
      <ArrowUp className="size-4" aria-hidden="true" />
    </button>
  ) : null;
}
