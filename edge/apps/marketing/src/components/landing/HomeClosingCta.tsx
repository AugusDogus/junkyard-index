import { ArrowRight } from "lucide-react";
import { FullTrial } from "../pricing/plans.ts";
import { buttonVariants } from "../ui/button.tsx";
import { cn } from "cn";

const STEPS = [
  {
    title: "Search every yard at once",
    body: "Year, make, model, or the VIN off the part you're replacing. One search covers every yard we index.",
  },
  {
    title: "See where it sits",
    body: "Each result names its yard and the day it arrived, so you can go while it's still fresh.",
  },
  {
    title: "Get word when one lands",
    body: `Save the search with ${FullTrial.planLabel} and we'll email you or ping Discord when a match is set out.`,
  },
] as const;

export function HomeClosingCta() {
  return (
    <section
      aria-labelledby="home-cta-title"
      className="border-border bg-muted/50 dark:bg-muted/30 border-t"
    >
      <div className="shell grid gap-12 py-16 sm:py-24 lg:grid-cols-12 lg:gap-8">
        <div className="flex flex-col gap-6 lg:col-span-6">
          <h2
            id="home-cta-title"
            className="text-4xl leading-[1.05] font-semibold tracking-tight text-balance sm:text-5xl"
          >
            Get to the part before the crusher does.
          </h2>
          <p className="text-muted-foreground max-w-[46ch] text-base leading-relaxed text-pretty sm:text-lg">
            Yards rotate their rows constantly, and the good cars get picked over fast. Know which
            yard has yours before you load the toolbox.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
            <a
              href="/auth/sign-up"
              className={cn(buttonVariants({ variant: "outline", size: "lg" }), "h-11 px-5")}
            >
              Create a free account
            </a>
            <a href="/search" className={cn(buttonVariants({ size: "lg" }), "h-11 gap-1.5 px-5")}>
              Search inventory
              <ArrowRight aria-hidden="true" />
            </a>
          </div>
        </div>
        <ol className="border-border flex flex-col border-t lg:col-span-5 lg:col-start-8 lg:self-end">
          {STEPS.map((step, index) => (
            <li key={step.title} className="border-border flex gap-5 border-b py-5">
              <span
                aria-hidden="true"
                className="text-muted-foreground w-6 shrink-0 pt-0.5 font-mono text-xs tabular-nums"
              >
                {String(index + 1).padStart(2, "0")}
              </span>
              <div className="flex flex-col gap-1">
                <h3 className="text-foreground text-base font-medium">{step.title}</h3>
                <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
                  {step.body}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
