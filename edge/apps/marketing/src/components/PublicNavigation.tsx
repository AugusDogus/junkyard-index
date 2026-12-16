import { useEffect, useRef, useState } from "react";
import {
  accountInitials,
  applyThemeChoice,
  readSessionAccount,
  readThemeChoice,
  refreshAccountAvatar,
  signOutAccount,
  type InitialAccountSlot,
  type ThemeChoice,
} from "./header-account.ts";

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

const menuItemClass =
  "board-step text-ink hover:bg-paper-2 focus-visible:outline-focus flex w-full items-center px-3 py-2 text-left text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid";

export type InternalHeaderRoute =
  | "/search"
  | "/settings/searches"
  | "/settings/notifications"
  | "/settings/billing"
  | "/settings/account";

function HeaderAccountSlot({
  signIn,
  initialAccount = { state: "guest" },
  onInternalNavigate,
  onInternalIntent,
}: {
  readonly signIn: string;
  readonly initialAccount?: InitialAccountSlot;
  readonly onInternalNavigate?: (href: InternalHeaderRoute) => void;
  readonly onInternalIntent?: (href: InternalHeaderRoute) => void;
}) {
  const [slot, setSlot] = useState<InitialAccountSlot>(initialAccount);
  const [imageFailed, setImageFailed] = useState(false);
  const [avatarRetried, setAvatarRetried] = useState(false);
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>("system");
  const [signingOut, setSigningOut] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTheme(readThemeChoice());
    const controller = new AbortController();

    void readSessionAccount(controller.signal).then((next) => {
      if (controller.signal.aborted) return;

      if (next) {
        setSlot((current) => {
          if (current.state === "account" && current.account.image !== next.image) {
            setImageFailed(false);
            setAvatarRetried(false);
          }

          return { state: "account", account: next };
        });
      } else {
        setSlot({ state: "guest" });
      }
    });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: MouseEvent) {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  if (slot.state === "pending") {
    return (
      <div className="relative shrink-0" data-account-menu="">
        <button
          type="button"
          aria-label="Account menu"
          aria-haspopup="menu"
          aria-expanded={false}
          aria-busy="true"
          className="border-rule-strong bg-paper text-ink relative inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border text-xs font-medium"
        >
          <span className="bg-paper-2 size-full rounded-full" />
        </button>
      </div>
    );
  }

  if (slot.state === "guest") {
    return (
      <a
        data-sign-in=""
        href={signIn}
        className="board-step border-rule-strong text-ink hover:border-ink inline-flex h-11 shrink-0 items-center justify-center border px-4 text-sm font-medium whitespace-nowrap active:translate-y-px"
      >
        Sign in
      </a>
    );
  }

  const { account } = slot;

  return (
    <div ref={containerRef} className="relative shrink-0" data-account-menu="">
      <button
        type="button"
        aria-label="Account menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="border-rule-strong bg-paper text-ink hover:border-ink focus-visible:outline-focus relative inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid"
      >
        {account.image && !imageFailed ? (
          <img
            src={account.image}
            alt={account.name ?? account.email}
            referrerPolicy="no-referrer"
            onError={() => {
              if (!avatarRetried && account.image?.includes("cdn.discordapp.com")) {
                setAvatarRetried(true);
                void refreshAccountAvatar().then((fresh) => {
                  if (fresh && fresh !== account.image) {
                    setSlot((current) =>
                      current.state === "account"
                        ? { state: "account", account: { ...current.account, image: fresh } }
                        : current,
                    );
                  } else {
                    setImageFailed(true);
                  }
                });
              } else {
                setImageFailed(true);
              }
            }}
            className="size-full rounded-full object-cover"
          />
        ) : (
          <span>{accountInitials(account)}</span>
        )}
      </button>
      {open && (
        <div
          role="menu"
          className="border-rule-strong bg-paper absolute right-0 z-50 mt-2 w-60 border py-1 shadow-lg"
        >
          <div className="border-rule border-b px-3 py-2.5">
            {account.name && (
              <p className="text-ink truncate text-sm leading-tight font-medium">{account.name}</p>
            )}
            <p className="text-ink-2 mt-0.5 truncate text-xs leading-tight">{account.email}</p>
          </div>
          {(
            [
              ["/search", "Search inventory"],
              ["/settings/searches", "Settings & saved searches"],
              ["/settings/notifications", "Notifications"],
              ["/settings/billing", "Plan & billing"],
              ["/settings/account", "Account"],
            ] as const
          ).map(([href, label]) => (
            <a
              key={href}
              role="menuitem"
              href={href}
              className={menuItemClass}
              onMouseEnter={() => onInternalIntent?.(href)}
              onFocus={() => onInternalIntent?.(href)}
              onClick={(event) => {
                if (
                  !onInternalNavigate ||
                  event.defaultPrevented ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }

                event.preventDefault();
                setOpen(false);
                onInternalNavigate(href);
              }}
            >
              {label}
            </a>
          ))}
          <div className="border-rule my-1 border-t" role="separator" />
          <div className="px-3 py-1.5">
            <p className="text-ink-3 mb-1.5 text-[0.6875rem] font-medium tracking-wider uppercase">
              Theme
            </p>
            <div className="grid grid-cols-3 gap-1" role="group" aria-label="Theme">
              {(["light", "dark", "system"] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-pressed={theme === choice}
                  onClick={() => {
                    applyThemeChoice(choice);
                    setTheme(choice);
                  }}
                  className={
                    "board-step border px-2 py-1 text-xs capitalize " +
                    (theme === choice
                      ? "border-ink bg-paper-2 text-ink font-medium"
                      : "border-rule text-ink-2 hover:border-rule-strong hover:text-ink")
                  }
                >
                  {choice}
                </button>
              ))}
            </div>
          </div>
          <div className="border-rule my-1 border-t" role="separator" />
          <a role="menuitem" href="/request-yard" className={menuItemClass + " text-ink-2 text-xs"}>
            Request a Yard
          </a>
          <a role="menuitem" href="/contact" className={menuItemClass + " text-ink-2 text-xs"}>
            Contact
          </a>
          <div className="border-rule my-1 border-t" role="separator" />
          <button
            role="menuitem"
            type="button"
            disabled={signingOut}
            onClick={() => {
              setSigningOut(true);
              void signOutAccount();
            }}
            className={menuItemClass + " disabled:opacity-50"}
          >
            {signingOut ? "Signing out..." : "Sign out"}
          </button>
        </div>
      )}
    </div>
  );
}

export function PublicHeader({
  pathname,
  returnPath,
  activeSection,
  initialAccount,
  onInternalNavigate,
  onInternalIntent,
}: {
  readonly pathname: string;
  readonly returnPath: string | null;
  readonly activeSection?: string;
  readonly initialAccount?: InitialAccountSlot;
  readonly onInternalNavigate?: (href: InternalHeaderRoute) => void;
  readonly onInternalIntent?: (href: InternalHeaderRoute) => void;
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
            <HeaderAccountSlot
              signIn={signIn}
              {...(initialAccount ? { initialAccount } : undefined)}
              {...(onInternalNavigate ? { onInternalNavigate } : undefined)}
              {...(onInternalIntent ? { onInternalIntent } : undefined)}
            />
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
