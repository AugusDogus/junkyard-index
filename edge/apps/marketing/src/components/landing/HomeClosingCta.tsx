import { primary, outline } from "./buttons.ts";

/** The close: the head beside its two actions, on the quiet second surface. */
export function HomeClosingCta() {
  return (
    <section aria-labelledby="home-cta-title" className="bg-paper-2 text-ink border-rule border-t">
      <div className="shell grid gap-6 py-16 sm:py-22 lg:grid-cols-12 lg:items-end lg:gap-8">
        <h2
          id="home-cta-title"
          className="text-display-s leading-[1.06] font-bold tracking-[-0.03em] lg:col-span-7"
        >
          Find your next donor vehicle.
        </h2>
        <div className="lg:col-span-5">
          <p className="text-ink-2 text-base leading-relaxed text-pretty">
            Search by year, make, model, or VIN across the yards we index.
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <a className={primary + " h-12 px-5 font-semibold"} href="/search">
              Search inventory
            </a>
            <a className={outline + " h-12 px-5 font-semibold"} href="/auth/sign-up">
              Create a free account
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
