import { Minus, Plus } from "lucide-react";

const inlineLinkClassName =
  "text-ink hover:text-signal whitespace-nowrap underline decoration-1 underline-offset-[0.3em] hover:decoration-2 focus-visible:outline-focus focus-visible:outline-2 focus-visible:outline-solid";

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
      className="shell border-rule grid gap-8 border-t py-14 sm:py-20 lg:grid-cols-12 lg:gap-8"
    >
      <div className="lg:sticky lg:top-28 lg:col-span-4 lg:self-start">
        <h2 id="home-faq-title" className="text-section leading-[1.06] font-semibold">
          Frequently asked questions
        </h2>
        <p className="text-ink-2 mt-2.5 text-sm leading-relaxed">
          How inventory indexing, search limits, and arrival alerts work.
        </p>
      </div>
      <div className="border-rule bg-paper-2 divide-rule divide-y overflow-hidden rounded-2xl border lg:col-span-8">
        {FAQ_ITEMS.map(({ question, answer }) => (
          <details key={question} className="group">
            <summary className="board-step hover:text-signal focus-visible:outline-focus flex w-full cursor-pointer list-none items-center justify-between gap-6 px-5 py-5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid sm:px-6 [&::-webkit-details-marker]:hidden">
              <h3 className="text-base leading-snug font-semibold tracking-[-0.015em] sm:text-lg">
                {question}
              </h3>
              <span
                className="border-rule-strong bg-paper-3 group-open:border-ink grid size-8 shrink-0 place-items-center rounded-lg border"
                aria-hidden="true"
              >
                <Plus className="size-4 group-open:hidden" />
                <Minus className="hidden size-4 group-open:block" />
              </span>
            </summary>
            <div className="text-ink-2 max-w-[65ch] px-5 pr-12 pb-6 text-sm leading-relaxed text-pretty sm:px-6 sm:text-base">
              {answer}
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}
