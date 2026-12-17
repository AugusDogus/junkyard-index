import { ChevronDown } from "lucide-react";
import { Card } from "../ui/card.tsx";

const inlineLinkClassName =
  "text-foreground font-medium whitespace-nowrap underline underline-offset-4 hover:opacity-80";

const FAQ_ITEMS = [
  {
    question: "What is Junkyard Index?",
    answer: (
      <p>
        Junkyard Index brings vehicle listings from multiple salvage yards into one search. Look up
        a year, make, model, or VIN to find potential donor vehicles, then check the yard listing
        for details before you visit.
      </p>
    ),
  },
  {
    question: "Can I search for a specific part?",
    answer: (
      <p>
        We index vehicles, not individual parts. Search for a vehicle that may have the part you
        need, then confirm compatibility and availability with the yard. A listed vehicle does not
        guarantee that a particular part is still on it.
      </p>
    ),
  },
  {
    question: "Which junkyards are included?",
    answer: (
      <p>
        We index inventory from sources including LKQ, Row52, and Pull-A-Part. Browse the{" "}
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
    question: "How often is the inventory updated?",
    answer: (
      <p>
        We refresh inventory daily. How soon a vehicle appears depends on when its yard publishes
        the listing. Vehicles and parts can be removed between updates, so confirm availability with
        the yard before making a trip.
      </p>
    ),
  },
  {
    question: "Is Junkyard Index free to use?",
    answer: (
      <p>
        Yes. Searches are free and unlimited, and each shows its first 24 results. Lite adds every
        result, advanced filters and saved searches. Full adds email and Discord alerts. See the{" "}
        <a href="/pricing" className={inlineLinkClassName}>
          plan comparison
        </a>{" "}
        for details.
      </p>
    ),
  },
  {
    question: "Can I get an alert when a vehicle arrives?",
    answer: (
      <p>
        Yes. With the Full plan, save a search and enable email or Discord alerts. We notify you
        when newly indexed vehicles match it. You can choose which saved searches send alerts and
        how you receive them.
      </p>
    ),
  },
];

export function HomeFaq() {
  return (
    <section
      aria-labelledby="home-faq-title"
      className="shell border-border grid gap-8 border-t py-14 sm:py-20 lg:grid-cols-12"
    >
      <div className="flex flex-col gap-2 lg:sticky lg:top-24 lg:col-span-4 lg:self-start">
        <h2 id="home-faq-title" className="text-2xl font-semibold tracking-tight sm:text-3xl">
          Frequently asked questions
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          How inventory indexing, search limits, and arrival alerts work.
        </p>
      </div>
      <Card className="divide-border gap-0 divide-y py-0 lg:col-span-8">
        {FAQ_ITEMS.map(({ question, answer }) => (
          <details key={question} className="group">
            <summary className="hover:bg-muted/50 flex w-full cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 text-left transition-colors outline-none [&::-webkit-details-marker]:hidden">
              <h3 className="text-sm leading-snug font-medium sm:text-base">{question}</h3>
              <ChevronDown
                className="text-muted-foreground size-4 shrink-0 transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <div className="text-muted-foreground max-w-[65ch] px-5 pb-5 text-sm leading-relaxed text-pretty">
              {answer}
            </div>
          </details>
        ))}
      </Card>
    </section>
  );
}
