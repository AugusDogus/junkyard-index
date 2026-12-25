import { useEffect, useRef, useState } from "react";
import {
  accountInitials,
  applyThemeChoice,
  readSessionAccount,
  SIGNED_IN_EVENT,
  readThemeChoice,
  refreshAccountAvatar,
  signOutAccount,
  type InitialAccountSlot,
  type ThemeChoice,
} from "./header-account.ts";
import { SiteStatus, statusPageUrl } from "./status/site-status.ts";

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
      ["/guides", "Guides & comparisons"],
    ],
  },
  {
    label: "Service",
    links: [
      ["/pricing", "Pricing"],
      ["/pro", "Pro for Flippers"],
      ["/bounties", "Parts Bounties"],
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
  "inline-flex min-h-10 items-center whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground sm:min-h-8";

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
        className="text-muted-foreground hover:text-foreground focus-visible:outline-ring flex items-center border-b-2 border-transparent px-1.5 text-[0.8125rem] font-medium whitespace-nowrap transition-colors first:-ml-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid aria-[current]:border-foreground aria-[current]:text-foreground sm:px-3 sm:text-sm sm:first:-ml-3"
      >
        {label}
      </a>
    );
  });
}

const menuItemClass =
  "text-foreground hover:bg-accent focus-visible:bg-accent flex w-full items-center rounded-md px-2 py-1.5 text-left text-sm outline-none transition-colors";

export type InternalHeaderRoute = "/settings/searches" | "/settings/billing";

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

    const readAccount = () =>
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

    readAccount();
    window.addEventListener(SIGNED_IN_EVENT, readAccount, { signal: controller.signal });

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
      <div className="relative flex shrink-0 items-center" data-account-menu="">
        <button
          type="button"
          aria-label="Account menu"
          aria-haspopup="menu"
          aria-expanded={false}
          aria-busy="true"
          className="bg-muted text-foreground relative flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border text-xs font-medium"
        >
          <span className="bg-muted size-full rounded-full" />
        </button>
      </div>
    );
  }

  if (slot.state === "guest") {
    return (
      <a
        data-sign-in=""
        href={signIn}
        className="border-border bg-background hover:bg-muted text-foreground inline-flex h-8 shrink-0 items-center justify-center rounded-lg border px-3 text-sm font-medium whitespace-nowrap transition-colors"
      >
        Sign in
      </a>
    );
  }

  const { account } = slot;

  return (
    <div ref={containerRef} className="relative flex shrink-0 items-center" data-account-menu="">
      <button
        type="button"
        aria-label="Account menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="bg-muted text-foreground hover:ring-foreground/15 focus-visible:ring-ring/50 relative flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border text-xs font-medium outline-none transition-shadow hover:ring-3 focus-visible:ring-3"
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
          className="bg-popover text-popover-foreground absolute top-full right-0 z-50 mt-2 w-60 rounded-lg border p-1 shadow-md"
        >
          <div className="mb-1 border-b px-2 pt-1.5 pb-2">
            {account.name && (
              <p className="text-foreground truncate text-sm leading-tight font-medium">
                {account.name}
              </p>
            )}
            <p className="text-muted-foreground mt-0.5 truncate text-xs leading-tight">
              {account.email}
            </p>
          </div>
          {(
            [
              ["/settings/searches", "Settings"],
              ["/settings/billing", "Plan & billing"],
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
          <div className="bg-border -mx-1 my-1 h-px" role="separator" />
          <div className="px-2 py-1.5">
            <p className="text-muted-foreground mb-1.5 text-xs font-medium">Theme</p>
            <div
              className="bg-muted grid grid-cols-3 gap-0.5 rounded-md p-0.5"
              role="group"
              aria-label="Theme"
            >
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
                    "rounded-[calc(var(--radius-md)-2px)] px-2 py-1 text-xs capitalize transition-colors " +
                    (theme === choice
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground")
                  }
                >
                  {choice}
                </button>
              ))}
            </div>
          </div>
          <div className="bg-border -mx-1 my-1 h-px" role="separator" />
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
      <header className="bg-background border-border sticky top-0 z-50 h-(--site-header-height) border-b">
        <a
          href="#main-content"
          className="bg-background text-foreground fixed top-2 left-2 z-50 -translate-y-[200%] rounded-lg border px-4 py-3 focus:translate-y-0"
        >
          Skip to content
        </a>
        <div className="shell h-full">
          <div className="flex h-full items-center gap-2 sm:gap-4 md:gap-8">
            <a
              data-brand-link=""
              href="/"
              className="text-foreground shrink-0 text-base leading-none font-semibold tracking-tight whitespace-nowrap sm:text-lg"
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
      <div className="border-border shell border-b md:hidden">
        <nav
          aria-label="Main"
          className="flex h-9 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <MainLinks pathname={pathname} activeSection={activeSection} />
        </nav>
      </div>
    </>
  );
}

/**
 * The footer's link to the status page. It renders the neutral "System
 * status" and fills in the live state near the screen (`data-status`), so cached
 * pages never show a stale outage: hydrated, from its own effect; on static
 * Astro pages, from PublicFooter.astro's script.
 */
function StatusChip() {
  const [status, setStatus] = useState<SiteStatus>("unknown");
  const chip = useRef<HTMLAnchorElement>(null);

  useEffect(() => (chip.current ? SiteStatus.whenNear(chip.current, setStatus) : undefined), []);

  return (
    <a
      ref={chip}
      data-status-chip=""
      data-status={status}
      href={statusPageUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="group/status border-border bg-card hover:bg-muted text-foreground focus-visible:outline-ring mt-3 inline-flex h-8 w-fit items-center gap-2 rounded-full border pr-2.5 pl-3 text-xs font-medium shadow-xs transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      <span
        aria-hidden="true"
        className="bg-muted-foreground/50 size-2 shrink-0 rounded-full transition-colors group-data-[status=degraded]/status:bg-amber-500 group-data-[status=degraded]/status:shadow-[0_0_0_3px_--alpha(var(--color-amber-500)/20%)] group-data-[status=downtime]/status:bg-red-500 group-data-[status=downtime]/status:shadow-[0_0_0_3px_--alpha(var(--color-red-500)/20%)] group-data-[status=operational]/status:bg-emerald-500 group-data-[status=operational]/status:shadow-[0_0_0_3px_--alpha(var(--color-emerald-500)/20%)]"
      />
      <span data-status-label="">{SiteStatus.label(status)}</span>
      <span className="text-muted-foreground -ml-0.5" aria-hidden="true">
        ↗
      </span>
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

export function PublicFooter() {
  return (
    <footer className="bg-background border-t">
      <div className="shell grid gap-10 pt-12 pb-10 sm:pt-14 lg:grid-cols-12 lg:gap-8">
        <div className="flex flex-col gap-2 lg:col-span-4">
          <p className="text-foreground text-base leading-none font-semibold tracking-tight">
            Junkyard Index
          </p>
          <p className="text-muted-foreground max-w-[32ch] text-sm text-pretty">
            Live donor vehicle inventory from salvage yards across North America.
          </p>
          <StatusChip />
        </div>
        <div className="lg:col-span-8">
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-8 gap-y-8 sm:grid-cols-3">
            {groups.map(({ label, links }) => (
              <div key={label}>
                <p
                  id={`footer-${label.toLowerCase()}`}
                  className="text-foreground mb-2 text-sm font-medium"
                >
                  {label}
                </p>
                <ul aria-labelledby={`footer-${label.toLowerCase()}`} className="text-sm">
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
        </div>
      </div>
    </footer>
  );
}
