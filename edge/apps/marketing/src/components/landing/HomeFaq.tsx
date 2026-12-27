import "./home-faq.css";
import { ArrowUpRight } from "lucide-react";
import { FullTrial } from "../pricing/plans.ts";
import { HOME_FAQ_ENTRIES } from "./home-metadata.ts";

const inlineLinkClassName =
  "text-foreground font-medium whitespace-nowrap underline underline-offset-4 hover:opacity-80";

const FAQ_ITEMS = [
  {
    question: HOME_FAQ_ENTRIES[0].question,
    answer: (
      <p>
        Junkyard Index brings vehicle listings from multiple salvage yards into one search. Look up
        a year, make, model, or VIN to find matching vehicles, then check the yard listing for
        details before you visit.
      </p>
    ),
  },
  {
    question: HOME_FAQ_ENTRIES[1].question,
    answer: (
      <p>
        We index vehicles, not individual parts. Search for a vehicle that may have the part you
        need, then confirm compatibility and availability with the yard. A listed vehicle does not
        guarantee that a particular part is still on it.
      </p>
    ),
  },
  {
    question: HOME_FAQ_ENTRIES[2].question,
    answer: (
      <p>
        We index inventory from chains including LKQ Pick Your Part, Pick-n-Pull, and Pull-A-Part,
        plus regional yards. Browse the{" "}
        <a href="#yards" className={inlineLinkClassName}>
          map and yard directory
        </a>{" "}
        above, or see{" "}
        <a href="/junkyards" className={inlineLinkClassName}>
          every yard by state
        </a>{" "}
        with its full inventory. If a yard is missing, you can{" "}
        <a href="/request-yard" className={inlineLinkClassName}>
          request it
        </a>
        .
      </p>
    ),
  },
  {
    question: HOME_FAQ_ENTRIES[3].question,
    answer: (
      <p>
        We refresh inventory daily. How soon a vehicle appears depends on when its yard publishes
        the listing. Vehicles and parts can be removed between updates, so confirm availability with
        the yard before making a trip.
      </p>
    ),
  },
  {
    question: HOME_FAQ_ENTRIES[4].question,
    answer: (
      <p>
        Yes. Searches are free and unlimited, each shows its first 24 results, and free accounts
        include 1 saved search. {FullTrial.planName} adds every result, advanced filters, unlimited
        saved searches, and email and Discord arrival alerts. See the{" "}
        <a href="/pricing" className={inlineLinkClassName}>
          plan comparison
        </a>{" "}
        for details.
      </p>
    ),
  },
  {
    question: HOME_FAQ_ENTRIES[5].question,
    answer: (
      <p>
        Yes. With {FullTrial.planLabel}, save a search and enable email or Discord alerts. We notify
        you when newly indexed vehicles match it. You can choose which saved searches send alerts
        and how you receive them.
      </p>
    ),
  },
];

export function HomeFaq() {
  return (
    <section aria-labelledby="home-faq-title" className="border-border border-t">
      <div className="shell grid gap-10 py-16 sm:py-24 lg:grid-cols-12 lg:gap-8">
        <div className="flex flex-col gap-4 lg:sticky lg:top-24 lg:col-span-4 lg:self-start">
          <h2
            id="home-faq-title"
            className="text-3xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-4xl"
          >
            Before you head to the yard
          </h2>
          <p className="text-muted-foreground max-w-[36ch] text-[0.9375rem] leading-relaxed text-pretty">
            How the index works, what it costs, and what a listing can and can&rsquo;t promise.
          </p>
          <a
            href="/contact"
            className="text-foreground group/contact mt-2 inline-flex w-fit items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
          >
            Ask us something else
            <ArrowUpRight
              className="size-3.5 transition-transform group-hover/contact:translate-x-0.5 group-hover/contact:-translate-y-0.5"
              aria-hidden="true"
            />
          </a>
        </div>
        <div className="border-border border-t lg:col-span-8">
          {FAQ_ITEMS.map(({ question, answer }, index) => (
            <details key={question} className="home-faq-item border-border group border-b">
              <summary className="flex w-full cursor-pointer list-none items-start gap-4 py-5 text-left outline-none sm:gap-6 sm:py-6 [&::-webkit-details-marker]:hidden">
                <span
                  aria-hidden="true"
                  className="text-muted-foreground w-6 shrink-0 pt-0.5 font-mono text-xs tabular-nums sm:pt-1"
                >
                  {String(index + 1).padStart(2, "0")}
                </span>
                <h3 className="text-foreground flex-1 text-base leading-snug font-medium text-pretty sm:text-lg">
                  {question}
                </h3>
                <span
                  aria-hidden="true"
                  className="home-faq-toggle border-border text-foreground relative mt-px size-7 shrink-0 rounded-full border transition-colors"
                />
              </summary>
              <div className="text-muted-foreground max-w-[62ch] pb-6 pl-10 text-[0.9375rem] leading-7 text-pretty sm:pb-7 sm:pl-12 [&_a]:text-foreground">
                {answer}
              </div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
