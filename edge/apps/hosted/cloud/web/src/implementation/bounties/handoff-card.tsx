import type {
  BountyHandoff,
  BuyerContact,
  DeliveryMethod,
  ShipToAddress,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Check, Copy, Loader2, Mail, MessageSquare, Phone } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { loadBountyHandoff } from "./client.ts";

/** Session recordings blank out marked text, and click tracking skips it. */
const MASKED = { "data-ph-mask": "" } as const;

export function formatPhone(phone: string): string {
  const match = /^(?:\+?1)?(\d{3})(\d{3})(\d{4})$/u.exec(phone.replace(/[^\d+]/gu, ""));

  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : phone;
}

export function addressLines(shipTo: ShipToAddress): readonly string[] {
  return [
    shipTo.name,
    shipTo.line1,
    ...(shipTo.line2 === null ? [] : [shipTo.line2]),
    `${shipTo.city}, ${shipTo.state} ${shipTo.postalCode}`,
  ];
}

const COPY_STATUS = {
  idle: "",
  copied: "Address copied",
  failed: "Your browser blocked copying. The address is selected, so you can copy it yourself.",
} as const;

function CopyAddress({
  text,
  selectAddress,
}: {
  readonly text: string;
  readonly selectAddress: () => void;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    if (timer.current !== null) clearTimeout(timer.current);

    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
      timer.current = setTimeout(() => setState("idle"), 2000);
    } catch {
      selectAddress();
      setState("failed");
    }
  };

  return (
    <>
      <button
        type="button"
        className="bounties-btn bounties-btn-touch handoff-copy"
        onClick={() => void copy()}
      >
        {state === "copied" ? (
          <Check aria-hidden="true" className="size-4" />
        ) : (
          <Copy aria-hidden="true" className="size-4" />
        )}
        {state === "copied" ? "Copied" : "Copy address"}
      </button>
      <span role="status" className={state === "failed" ? "handoff-note" : "sr-only"}>
        {COPY_STATUS[state]}
      </span>
    </>
  );
}

function EmailLink({ name, email }: { readonly name: string; readonly email: string }) {
  return (
    <a href={`mailto:${email}`} className="bounties-btn bounties-btn-touch">
      <Mail aria-hidden="true" className="size-4" />
      Email {name}
    </a>
  );
}

/** How the puller reaches the buyer. */
function ReachBuyer({ name, contact }: { readonly name: string; readonly contact: BuyerContact }) {
  return (
    <div className="handoff-reach">
      <span {...MASKED} className="ph-no-capture handoff-contact">
        {contact.by === "phone" ? formatPhone(contact.phone) : contact.email}
      </span>
      <div className="handoff-actions ph-no-capture">
        {contact.by === "phone" ? (
          <>
            <a href={`sms:${contact.phone}`} className="bounties-btn bounties-btn-touch">
              <MessageSquare aria-hidden="true" className="size-4" />
              Text
            </a>
            <a href={`tel:${contact.phone}`} className="bounties-btn bounties-btn-touch">
              <Phone aria-hidden="true" className="size-4" />
              Call
            </a>
          </>
        ) : (
          <EmailLink name={name} email={contact.email} />
        )}
      </div>
    </div>
  );
}

function ReachPuller({ name, email }: { readonly name: string; readonly email: string }) {
  return (
    <div className="handoff-reach">
      <span {...MASKED} className="ph-no-capture handoff-contact">
        {email}
      </span>
      <div className="handoff-actions ph-no-capture">
        <EmailLink name={name} email={email} />
      </div>
    </div>
  );
}

function Address({
  shipTo,
  copyable,
}: {
  readonly shipTo: ShipToAddress;
  readonly copyable: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const lines = addressLines(shipTo);

  return (
    <div className="handoff-address-row">
      <address
        ref={ref}
        {...MASKED}
        className={"ph-no-capture handoff-address" + (copyable ? " handoff-label" : "")}
      >
        {lines.map((line, index) => (
          <span key={`${index}-${line}`}>{line}</span>
        ))}
      </address>
      {copyable && (
        <CopyAddress
          text={lines.join("\n")}
          selectAddress={() => {
            if (ref.current) window.getSelection()?.selectAllChildren(ref.current);
          }}
        />
      )}
    </div>
  );
}

function PullerDetails({
  handoff,
  shipped,
}: {
  readonly handoff: BountyHandoff;
  readonly shipped: boolean;
}): ReactNode {
  if (handoff.kind === "ship") {
    const { name } = handoff.shipTo;

    return (
      <>
        <h4 className="handoff-title">Ship to</h4>
        <Address shipTo={handoff.shipTo} copyable />
        <ReachBuyer name={name} contact={handoff.contact} />
        <p className="handoff-note">
          {shipped ? "" : "Use this only to send the part. "}
          It closes when the buyer confirms delivery, or 30 days after you{" "}
          {shipped ? "shipped it" : "pull or ship the part"}.
        </p>
      </>
    );
  }

  const { buyerName: name, contact } = handoff;
  const reach = contact.by === "phone" ? "Text or call" : "Email";

  if (handoff.kind === "pickup")
    return (
      <>
        <h4 className="handoff-title">Meet {name}</h4>
        <p className="handoff-lead">
          {reach} them to agree on a time and a public place. Then bring the part.
        </p>
        <ReachBuyer name={name} contact={contact} />
        <p className="handoff-note">
          Use this only to set up the pickup. It closes when they confirm they have the part, or 30
          days after you pull it.
        </p>
      </>
    );

  return (
    <>
      <h4 className="handoff-title">Ask {name} where to send it</h4>
      <p className="handoff-lead">
        They paid without giving an address. {reach} them before you ship.
      </p>
      <ReachBuyer name={name} contact={contact} />
    </>
  );
}

function BuyerDetails({
  handoff,
  shipped,
}: {
  readonly handoff: BountyHandoff;
  readonly shipped: boolean;
}): ReactNode {
  const { puller, contact } = handoff;

  const yours = (
    <span {...MASKED} className="ph-no-capture">
      {contact.by === "phone" ? formatPhone(contact.phone) : contact.email}
    </span>
  );

  if (handoff.kind === "ship")
    return (
      <>
        <h4 className="handoff-title">
          {puller.name} {shipped ? "shipped" : "ships"} it to
        </h4>
        <Address shipTo={handoff.shipTo} copyable={false} />
        <p className="handoff-lead">
          They also see {yours}.{" "}
          {shipped ? "Questions? Email them." : "Something wrong here? Tell them before they ship."}
        </p>
        <ReachPuller {...puller} />
        <p className="handoff-note">
          We show this to {puller.name} and nobody else. It closes when you confirm delivery or get
          a refund, or 30 days after they pull or ship the part.
        </p>
      </>
    );

  if (handoff.kind === "pickup")
    return (
      <>
        <h4 className="handoff-title">{puller.name} will contact you to meet</h4>
        <p className="handoff-lead">
          They see {yours}
          {handoff.yardName === null ? "" : ` and are pulling the part at ${handoff.yardName}`}.
          Agree on a time and a public place, and look the part over before you confirm.
        </p>
        <ReachPuller {...puller} />
        <p className="handoff-note">
          We show your details to {puller.name} and nobody else. They close when you confirm you
          have the part or get a refund, or 30 days after they pull it.
        </p>
      </>
    );

  return (
    <>
      <h4 className="handoff-title">Send {puller.name} your address</h4>
      <p className="handoff-lead">
        Your payment came through without one, so they do not know where to ship the part.
      </p>
      <ReachPuller {...puller} />
    </>
  );
}

export function HandoffDetails({
  handoff,
  viewer,
  shipped,
}: {
  readonly handoff: BountyHandoff;
  readonly viewer: "buyer" | "puller";
  readonly shipped: boolean;
}) {
  return viewer === "puller" ? (
    <PullerDetails handoff={handoff} shipped={shipped} />
  ) : (
    <BuyerDetails handoff={handoff} shipped={shipped} />
  );
}

const signInHref = (bountyId: string) =>
  "/auth/sign-in?returnTo=" + encodeURIComponent(`/bounties?bounty=${bountyId}`);

const SAMPLE = {
  contact: { by: "phone", phone: "+15555550100" },
  puller: { name: "Puller P.", email: "puller@example.com" },
} as const;

/** Drawn as blank shapes while the real details load, so the card is as tall as what replaces it. */
const PLACEHOLDERS = {
  ship: {
    kind: "ship",
    shipTo: {
      name: "Buyer Name",
      line1: "1000 Example Street",
      line2: null,
      city: "Example City",
      state: "TX",
      postalCode: "00000",
    },
    ...SAMPLE,
  },
  pickup: { kind: "pickup", buyerName: "Buyer B.", yardName: "Example Yard", ...SAMPLE },
} as const;

type Loaded =
  | { readonly state: "loading" }
  | Exclude<Awaited<ReturnType<typeof loadBountyHandoff>>, { readonly state: "failed" }>
  | { readonly state: "failed"; readonly message: string; readonly retrying: boolean };

/**
 * What the buyer and puller need from each other while the payment is held. Details live in this
 * component only: they are never stored on the device.
 */
export function HandoffCard({
  bountyId,
  viewer,
  delivery,
  shipped,
}: {
  readonly bountyId: string;
  readonly viewer: "buyer" | "puller";
  readonly delivery: DeliveryMethod;
  readonly shipped: boolean;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [announcement, setAnnouncement] = useState("");
  const cardRef = useRef<HTMLElement>(null);

  const load = useCallback(
    async (asked: "first" | "again", signal?: AbortSignal) => {
      if (asked === "again") {
        setAnnouncement("Trying again");
        setLoaded((current) =>
          current.state === "failed" ? { ...current, retrying: true } : current,
        );
      }

      const result = await loadBountyHandoff(bountyId);

      if (signal?.aborted) return;

      const hadFocus = cardRef.current?.contains(document.activeElement) ?? false;
      setLoaded(result.state === "failed" ? { ...result, retrying: false } : result);

      if (asked === "first") return;

      setAnnouncement(result.state === "failed" ? `Still not loaded. ${result.message}` : "Loaded");

      // The button that had the focus is gone, so read on from the card that replaced it.
      if (hadFocus && result.state !== "failed") cardRef.current?.focus();
    },
    [bountyId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load("first", controller.signal);

    return () => controller.abort();
  }, [load]);

  const failed = loaded.state === "failed";

  // A yard often has no signal, so try again as soon as there is one.
  useEffect(() => {
    if (!failed) return;

    const retry = () => void load("again");
    window.addEventListener("online", retry);

    return () => window.removeEventListener("online", retry);
  }, [failed, load]);

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      className="handoff"
      aria-label="Delivery details"
      aria-busy={loaded.state === "loading"}
    >
      <span role="status" className="sr-only">
        {loaded.state === "loading" ? "Getting the delivery details" : announcement}
      </span>

      {loaded.state === "loading" && (
        <div className="handoff-placeholder" aria-hidden="true" inert>
          <HandoffDetails handoff={PLACEHOLDERS[delivery]} viewer={viewer} shipped={shipped} />
        </div>
      )}

      {loaded.state === "ready" && (
        <HandoffDetails handoff={loaded.handoff} viewer={viewer} shipped={shipped} />
      )}

      {loaded.state === "closed" && <p className="handoff-lead">{loaded.message}</p>}

      {loaded.state === "signed_out" && (
        <>
          <p className="handoff-lead">You are signed out. Sign in again to see these details.</p>
          <a href={signInHref(bountyId)} className="bounties-btn bounties-btn-touch">
            Sign in again
          </a>
        </>
      )}

      {loaded.state === "failed" && (
        <>
          <div role="alert">
            <h4 className="handoff-title">
              {viewer === "puller"
                ? "The buyer’s details did not load"
                : "The details did not load"}
            </h4>
            <p className="handoff-lead mt-1">{loaded.message}</p>
          </div>
          <button
            type="button"
            className="bounties-btn bounties-btn-touch"
            // A disabled button would drop the focus.
            aria-disabled={loaded.retrying}
            aria-busy={loaded.retrying}
            onClick={() => {
              if (!loaded.retrying) void load("again");
            }}
          >
            {loaded.retrying && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
            Try again
          </button>
        </>
      )}
    </section>
  );
}
