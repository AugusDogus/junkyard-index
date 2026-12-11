const links = [
  ["/junkyards", "Junkyards"],
  ["/map", "Map"],
  ["/cars", "Cars"],
  ["/pricing", "Pricing"],
  ["/search", "Search"],
];

const groups = [
  {
    label: "Browse",
    links: [
      ["/", "Home"],
      ["/map", "Yard map"],
      ["/search", "Search"],
      ["/junkyards", "Junkyards"],
      ["/chains", "Chains"],
      ["/cars", "Cars by make"],
    ],
  },
  {
    label: "Service",
    links: [
      ["/pricing", "Pricing"],
      ["/request-yard", "Request a Yard"],
      ["/contact", "Contact"],
      ["https://github.com/AugusDogus/junkyard-index", "GitHub"],
    ],
  },
  {
    label: "Legal",
    links: [
      ["/privacy", "Privacy Policy"],
      ["/terms", "Terms of Service"],
    ],
  },
] as const;

const linkClass =
  "board-step inline-flex min-h-11 items-center whitespace-nowrap text-ink underline decoration-transparent decoration-2 underline-offset-[0.3em] hover:text-signal hover:decoration-current sm:min-h-9";

function MainLinks({
  pathname,
  activeSection,
}: {
  readonly pathname: string;
  readonly activeSection: string | undefined;
}) {
  return links.map(([href, label]) => {
    const current =
      pathname === href
        ? "page"
        : pathname.startsWith(href + "/") || activeSection === href
          ? "true"
          : undefined;

    return (
      <a
        key={href}
        href={href}
        aria-current={current}
        className="board-step text-ink-2 hover:text-signal focus-visible:outline-focus flex items-center border-b border-transparent px-1.5 text-[0.8125rem] font-medium whitespace-nowrap first:-ml-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid aria-[current]:border-ink aria-[current]:text-ink sm:px-3 sm:text-[0.9375rem] sm:first:-ml-3"
      >
        {label}
      </a>
    );
  });
}

export function PublicHeader({
  pathname,
  returnPath,
  activeSection,
}: {
  readonly pathname: string;
  readonly returnPath: string | null;
  readonly activeSection?: string;
}) {
  const signIn = returnPath
    ? "/auth/sign-in?returnTo=" + encodeURIComponent(returnPath)
    : "/auth/sign-in";

  return (
    <>
      <header className="bg-paper border-rule-strong sticky top-0 z-50 border-b">
        <a
          href="#main-content"
          className="bg-paper text-ink fixed top-2 left-2 z-50 -translate-y-[200%] border px-4 py-3 focus:translate-y-0"
        >
          Skip to content
        </a>
        <div className="shell">
          <div className="flex h-16 items-center gap-2 sm:h-18 sm:gap-4 md:gap-8">
            <a
              data-brand-link=""
              href="/"
              className="text-ink shrink-0 text-lg leading-none font-medium tracking-[-0.055em] whitespace-nowrap sm:text-xl md:text-2xl"
            >
              Junkyard Index
            </a>
            <nav aria-label="Main" className="hidden self-stretch md:flex">
              <MainLinks pathname={pathname} activeSection={activeSection} />
            </nav>
            <div className="flex-1"></div>
            <a
              data-sign-in=""
              href={signIn}
              className="board-step border-rule-strong text-ink hover:border-ink inline-flex h-11 shrink-0 items-center justify-center border px-4 text-sm font-medium whitespace-nowrap active:translate-y-px"
            >
              Sign in
            </a>
          </div>
        </div>
      </header>
      <div className="border-rule-strong shell border-b md:hidden">
        <nav
          aria-label="Main"
          className="flex h-10 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <MainLinks pathname={pathname} activeSection={activeSection} />
        </nav>
      </div>
    </>
  );
}

export function PublicFooter() {
  return (
    <footer className="border-rule-strong bg-paper border-t">
      <div className="shell pt-14 pb-12 sm:pt-16">
        <p className="text-ink text-section tracking-display leading-none font-medium">
          Junkyard Index
        </p>
        <div className="border-rule-strong mt-8 grid gap-10 border-t pt-8 lg:grid-cols-12 lg:gap-8">
          <nav
            aria-label="Footer"
            className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-3 lg:col-span-9"
          >
            {groups.map(({ label, links }) => (
              <div key={label}>
                <p
                  id={`footer-${label.toLowerCase()}`}
                  className="text-ink-3 mb-3 text-sm font-medium"
                >
                  {label}
                </p>
                <ul aria-labelledby={`footer-${label.toLowerCase()}`} className="text-[0.9375rem]">
                  {links.map(([href, text]) => (
                    <li key={href}>
                      <a href={href} className={linkClass}>
                        {text}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
          <div className="lg:col-span-3 lg:justify-self-end">
            <a
              href="https://status.junkyardindex.com"
              target="_blank"
              rel="noopener noreferrer"
              className={linkClass}
            >
              System status
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
