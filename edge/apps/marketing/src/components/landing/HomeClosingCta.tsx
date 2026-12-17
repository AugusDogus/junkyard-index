import { buttonVariants } from "../ui/button.tsx";
import { Card } from "../ui/card.tsx";
import { cn } from "cn";

export function HomeClosingCta() {
  return (
    <section aria-labelledby="home-cta-title" className="shell pb-16 sm:pb-20">
      <Card className="gap-6 p-6 sm:p-10 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-col gap-2">
          <h2 id="home-cta-title" className="text-2xl font-semibold tracking-tight sm:text-3xl">
            Find your next donor vehicle.
          </h2>
          <p className="text-muted-foreground max-w-[46ch] text-sm leading-relaxed sm:text-base">
            Search by year, make, model, or VIN across the yards we index.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <a href="/search" className={cn(buttonVariants({ size: "lg" }))}>
            Search inventory
          </a>
          <a
            href="/auth/sign-up"
            className={cn(buttonVariants({ variant: "outline", size: "lg" }))}
          >
            Create a free account
          </a>
        </div>
      </Card>
    </section>
  );
}
