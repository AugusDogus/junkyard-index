import { primary, outline } from "./buttons.ts";

/** The close: the head beside its two actions, on the quiet second surface. */
export function HomeClosingCta() {
  return (
    <section aria-labelledby="home-cta-title" className="shell pb-16 sm:pb-20">
      <div className="border-rule bg-paper-2 grid gap-6 rounded-2xl border p-8 sm:p-12 lg:grid-cols-12 lg:items-center lg:gap-8">
        <div className="lg:col-span-7">
          <h2
            id="home-cta-title"
            className="text-display-s leading-[1.06] font-bold tracking-[-0.03em]"
          >
            Find your next donor vehicle.
          </h2>
          <p className="text-ink-2 mt-3 max-w-[46ch] text-base leading-relaxed text-pretty">
            Search by year, make, model, or VIN across every yard we index.
          </p>
        </div>
        <div className="flex flex-wrap gap-3 lg:col-span-5 lg:justify-end">
          <a className={primary + " h-12 px-6"} href="/search">
            Search inventory
          </a>
          <a className={outline + " h-12 px-6"} href="/auth/sign-up">
            Create a free account
          </a>
        </div>
      </div>
    </section>
  );
}
