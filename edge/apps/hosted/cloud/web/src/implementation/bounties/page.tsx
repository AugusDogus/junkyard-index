import {
  calculateBountyFees,
  canCancelBounty,
  DEFAULT_PLATFORM_FEE_BPS,
  formatUsd,
  isUnpaid,
  type BountyBoardState,
  type BountySummary,
  type DeliveryPreference,
  type PayoutStatus,
} from "@junkyard-index/hosted-cloud-web/bounties";
import {
  IntentDrafts,
  type BountyDraft,
  type PullerProfileDraft,
} from "@junkyard-index/marketing/intent-drafts";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Button } from "@junkyard-index/marketing/ui/button";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@junkyard-index/marketing/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
import {
  ArrowUpRight,
  Camera,
  CheckCircle2,
  ChevronDown,
  Loader2,
  MapPin,
  Package,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Truck,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  loadBountyBoard,
  releaseEscrowPayout,
  resolvePullerZip,
  sendBountyCommand,
  startConnectOnboarding,
  startEscrowCheckout,
  syncConnectStatus,
  uploadProofPhoto,
} from "./client.ts";
import "./bounties.css";

interface Prefill {
  readonly openNew: boolean;
  readonly openPuller: boolean;
  readonly openOffer?: boolean | undefined;
  readonly highlightBountyId: string;
  /** Stripe sent the buyer back here after paying for the highlighted bounty. */
  readonly paidAtCheckout?: boolean | undefined;
  readonly initialQuery: string;
  readonly initialZip: string;
  readonly initialRadius: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly trim: string;
  readonly vin: string;
  readonly yard: string;
  readonly city: string;
  readonly state: string;
}

export interface PullerPrefillInput {
  readonly yard: string;
  readonly city: string;
  readonly state: string;
}

export function buildPostBountyReturnTo(prefill: Prefill): string {
  const params = new URLSearchParams({ action: "post" });

  const entries: readonly (readonly [string, string])[] = [
    ["q", prefill.initialQuery],
    ["zip", prefill.initialZip],
    ["radius", prefill.initialRadius !== "100" ? prefill.initialRadius : ""],
    ["year", prefill.year],
    ["make", prefill.make],
    ["model", prefill.model],
    ["trim", prefill.trim],
    ["vin", prefill.vin],
    ["yard", prefill.yard],
    ["city", prefill.city],
    ["state", prefill.state],
  ];

  for (const [key, raw] of entries) {
    const value = raw.trim();

    if (value) params.set(key, value);
  }

  return "/bounties?" + params.toString();
}

export function buildPullerReturnTo(prefill: PullerPrefillInput): string {
  const params = new URLSearchParams({ action: "become-puller" });
  const yard = prefill.yard.trim();
  const city = prefill.city.trim();
  const state = prefill.state.trim();

  if (yard) params.set("yard", yard);

  if (city) params.set("city", city);

  if (state) params.set("state", state);

  return "/bounties?" + params.toString();
}

export function resolvePullerInitialFields(
  initial: Extract<BountyBoardState["viewer"], { kind: "account" }>["pullerProfile"],
  defaultName: string,
  prefill: PullerPrefillInput,
  draft?: PullerProfileDraft | null,
) {
  if (initial) {
    return {
      displayName: initial.displayName,
      homeZip: initial.homeZip,
      metroArea: initial.metroArea,
      frequentYards: initial.frequentYards,
      specialties: initial.specialties ?? "",
      canShip: initial.canShip,
      emailAlertsEnabled: initial.emailAlertsEnabled ?? true,
    };
  }

  const metroArea = [prefill.city.trim(), prefill.state.trim()].filter(Boolean).join(", ");

  if (draft) {
    return {
      displayName: draft.displayName || defaultName,
      homeZip: draft.homeZip,
      metroArea: draft.metroArea || metroArea,
      frequentYards: draft.frequentYards || prefill.yard.trim(),
      specialties: draft.specialties,
      canShip: draft.canShip,
      emailAlertsEnabled: draft.emailAlertsEnabled,
    };
  }

  return {
    displayName: defaultName,
    homeZip: "",
    metroArea,
    frequentYards: prefill.yard.trim(),
    specialties: "",
    canShip: true,
    emailAlertsEnabled: true,
  };
}

export function resolveBountyInitialFields(
  prefill: Prefill,
  draft?: BountyDraft | null,
): BountyDraft {
  if (draft) {
    return {
      partName: draft.partName,
      partNumber: draft.partNumber,
      yearMin: draft.yearMin || prefill.year || "2015",
      yearMax: draft.yearMax || prefill.year || "2018",
      make: draft.make || prefill.make,
      model: draft.model || prefill.model,
      trim: draft.trim || prefill.trim,
      referenceVin: draft.referenceVin || prefill.vin,
      preferredYard: draft.preferredYard || prefill.yard,
      destinationZip: draft.destinationZip || prefill.initialZip,
      deliveryPreference: draft.deliveryPreference,
      bountyDollars: draft.bountyDollars || "175",
      shippingDollars: draft.shippingDollars || "35",
      notes: draft.notes,
    };
  }

  return {
    partName: "",
    partNumber: "",
    yearMin: prefill.year || "2015",
    yearMax: prefill.year || "2018",
    make: prefill.make,
    model: prefill.model,
    trim: prefill.trim,
    referenceVin: prefill.vin,
    preferredYard: prefill.yard,
    destinationZip: prefill.initialZip,
    deliveryPreference: "ship_to_me",
    bountyDollars: "175",
    shippingDollars: "35",
    notes: "",
  };
}

const US_STATES = [
  "AL",
  "AK",
  "AZ",
  "AR",
  "CA",
  "CO",
  "CT",
  "DE",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
] as const;

const STATE_FILTER_ITEMS = [
  { value: "", label: "All states" },
  ...US_STATES.map((abbr) => ({ value: abbr, label: abbr })),
];

const RADIUS_ITEMS = [
  { value: "25", label: "25 mi" },
  { value: "50", label: "50 mi" },
  { value: "60", label: "60 mi" },
  { value: "100", label: "100 mi" },
  { value: "250", label: "250 mi" },
] as const;

const DELIVERY_ITEMS = [
  { value: "ship_to_me", label: "Ship to me" },
  { value: "local_pickup", label: "Local pickup" },
  { value: "either", label: "Shipping or local pickup" },
] as const;

function parseDollarsToCents(raw: string): number {
  const num = Number(raw);

  if (!Number.isFinite(num) || num < 0) return 0;

  return Math.round(num * 100);
}

function formatDeliveryPreference(preference: DeliveryPreference): string {
  if (preference === "ship_to_me") return "Ship to buyer";

  if (preference === "local_pickup") return "Local pickup";

  return "Ship or pickup";
}

function formatBountyStatus(status: BountySummary["status"]): string {
  if (status === "open") return "Open";

  if (status === "claimed") return "Claimed";

  if (status === "pulled") return "Pulled";

  if (status === "shipped") return "Shipped";

  if (status === "completed") return "Completed";

  return "Cancelled";
}

function formatPullerPayout(
  bountyCents: number,
  platformFeeCents: number,
  shippingCents: number,
): string {
  const pullerPartCents = Math.max(0, bountyCents - platformFeeCents);

  if (shippingCents > 0) {
    return `Puller gets ${formatUsd(pullerPartCents)} + ${formatUsd(shippingCents)} shipping`;
  }

  return `Puller gets ${formatUsd(pullerPartCents)}`;
}

const PAYOUT_SETUP: Readonly<
  Record<PayoutStatus, { readonly label: string; readonly note: string }>
> = {
  not_started: { label: "Not set up", note: "Set up payouts with Stripe to get paid." },
  pending: {
    label: "Finish setting up payouts",
    note: "Stripe needs a few more details before it can pay you.",
  },
  enabled: { label: "Ready", note: "You are paid when a buyer confirms delivery." },
  restricted: {
    label: "On hold",
    note: "Stripe cannot pay you right now. Continue Stripe setup to see what it needs.",
  },
};

function searchHrefFor(bounty: BountySummary): string {
  const params = new URLSearchParams({
    q: `${bounty.make} ${bounty.model}`,
    minYear: String(bounty.yearMin),
    maxYear: String(bounty.yearMax),
  });

  return "/search?" + params.toString();
}

function PostBountyDialog({
  open,
  onOpenChange,
  signedIn,
  prefill,
  onCreated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly signedIn: boolean;
  readonly prefill: Prefill;
  readonly onCreated: () => Promise<void>;
}) {
  const initialFields = resolveBountyInitialFields(prefill);
  const [partName, setPartName] = useState(initialFields.partName);
  const [partNumber, setPartNumber] = useState(initialFields.partNumber);
  const [yearMin, setYearMin] = useState(initialFields.yearMin);
  const [yearMax, setYearMax] = useState(initialFields.yearMax);
  const [make, setMake] = useState(initialFields.make);
  const [model, setModel] = useState(initialFields.model);
  const [trim, setTrim] = useState(initialFields.trim);
  const [referenceVin, setReferenceVin] = useState(initialFields.referenceVin);
  const [preferredYard, setPreferredYard] = useState(initialFields.preferredYard);
  const [destinationZip, setDestinationZip] = useState(initialFields.destinationZip);

  const [deliveryPreference, setDeliveryPreference] = useState<DeliveryPreference>(
    initialFields.deliveryPreference,
  );

  const [bountyDollars, setBountyDollars] = useState(initialFields.bountyDollars);
  const [shippingDollars, setShippingDollars] = useState(initialFields.shippingDollars);
  const [notes, setNotes] = useState(initialFields.notes);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;

      return;
    }

    const restored = resolveBountyInitialFields(prefill, IntentDrafts.readBounty());
    setPartName(restored.partName);
    setPartNumber(restored.partNumber);
    setYearMin(restored.yearMin);
    setYearMax(restored.yearMax);
    setMake(restored.make);
    setModel(restored.model);
    setTrim(restored.trim);
    setReferenceVin(restored.referenceVin);
    setPreferredYard(restored.preferredYard);
    setDestinationZip(restored.destinationZip);
    setDeliveryPreference(restored.deliveryPreference);
    setBountyDollars(restored.bountyDollars);
    setShippingDollars(restored.shippingDollars);
    setNotes(restored.notes);
    hydratedRef.current = true;
  }, [open, prefill]);

  const currentDraft: BountyDraft = {
    partName,
    partNumber,
    yearMin,
    yearMax,
    make,
    model,
    trim,
    referenceVin,
    preferredYard,
    destinationZip,
    deliveryPreference,
    bountyDollars,
    shippingDollars,
    notes,
  };

  useEffect(() => {
    if (!open || !hydratedRef.current) return;

    const hasUserInput = Boolean(
      partName.trim() ||
      partNumber.trim() ||
      make.trim() ||
      model.trim() ||
      trim.trim() ||
      referenceVin.trim() ||
      preferredYard.trim() ||
      destinationZip.trim() ||
      notes.trim(),
    );

    if (hasUserInput) IntentDrafts.saveBounty(currentDraft);
  }, [
    bountyDollars,
    deliveryPreference,
    destinationZip,
    make,
    model,
    notes,
    open,
    partName,
    partNumber,
    preferredYard,
    referenceVin,
    shippingDollars,
    trim,
    yearMax,
    yearMin,
  ]);

  const postReturnTo = buildPostBountyReturnTo(prefill);
  const encodedPostReturnTo = encodeURIComponent(postReturnTo);

  const persistBeforeAuth = () => {
    IntentDrafts.saveBounty(currentDraft);
    IntentDrafts.savePendingReturn({ path: postReturnTo, action: "post_bounty" });
  };

  const fees = calculateBountyFees(
    parseDollarsToCents(bountyDollars),
    parseDollarsToCents(shippingDollars),
    DEFAULT_PLATFORM_FEE_BPS,
  );

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!signedIn) {
      persistBeforeAuth();
      window.location.assign(`/auth/sign-up?returnTo=${encodedPostReturnTo}`);

      return;
    }

    setPending(true);
    setError(null);

    const res = await sendBountyCommand({
      action: "create_bounty",
      partName,
      partNumber: partNumber.trim() || undefined,
      yearMin: Number(yearMin),
      yearMax: Number(yearMax),
      make,
      model,
      trim: trim.trim() || undefined,
      referenceVin: referenceVin.trim() || undefined,
      preferredYard: preferredYard.trim() || undefined,
      notes: notes.trim() || undefined,
      destinationZip,
      deliveryPreference,
      bountyCents: fees.bountyCents,
      shippingCents: fees.shippingCents,
    });

    setPending(false);

    if (!res.ok) {
      setError(res.error);

      return;
    }

    IntentDrafts.clearBounty();
    IntentDrafts.clearPendingReturn();
    await onCreated();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90svh] overflow-y-auto overscroll-contain sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Post a part bounty</DialogTitle>
          <DialogDescription>
            We automatically link matching donor cars across 459 yards so local pullers can see
            exact yards and rows near them.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="flex flex-col gap-4">
          {!signedIn && (
            <p className="rounded-lg border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
              Fill out your part request now. Your draft stays saved while you sign in or create a
              free account to publish.
            </p>
          )}
          {error && <div className="bounty-alert bounty-alert-error">{error}</div>}

          <div className="bounty-form-grid bounty-form-grid-2">
            <div className="bounty-field">
              <label htmlFor="b-part">Specific part needed</label>
              <input
                id="b-part"
                className="bounties-input"
                required
                minLength={3}
                maxLength={200}
                placeholder="e.g. Driver side adaptive LED headlight assembly"
                value={partName}
                onChange={(e) => setPartName(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-partnum">OEM part number (optional)</label>
              <input
                id="b-partnum"
                className="bounties-input"
                maxLength={80}
                placeholder="e.g. 63117419633"
                value={partNumber}
                onChange={(e) => setPartNumber(e.target.value)}
              />
            </div>
          </div>

          <div className="bounty-form-grid bounty-form-grid-3">
            <div className="bounty-field">
              <label htmlFor="b-make">Make</label>
              <input
                id="b-make"
                className="bounties-input"
                required
                placeholder="e.g. BMW"
                value={make}
                onChange={(e) => setMake(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-model">Model</label>
              <input
                id="b-model"
                className="bounties-input"
                required
                placeholder="e.g. 330i"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-trim">Trim (optional)</label>
              <input
                id="b-trim"
                className="bounties-input"
                placeholder="e.g. M Sport, King Ranch"
                value={trim}
                onChange={(e) => setTrim(e.target.value)}
              />
            </div>
          </div>

          <div className="bounty-form-grid bounty-form-grid-3">
            <div className="bounty-field">
              <label htmlFor="b-ymin">Start year</label>
              <input
                id="b-ymin"
                type="number"
                min={1950}
                max={2030}
                required
                className="bounties-input"
                value={yearMin}
                onChange={(e) => setYearMin(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-ymax">End year</label>
              <input
                id="b-ymax"
                type="number"
                min={1950}
                max={2030}
                required
                className="bounties-input"
                value={yearMax}
                onChange={(e) => setYearMax(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-zip">Destination ZIP</label>
              <input
                id="b-zip"
                className="bounties-input"
                required
                pattern="[0-9]{5}"
                maxLength={5}
                placeholder="78701"
                value={destinationZip}
                onChange={(e) => setDestinationZip(e.target.value)}
              />
            </div>
          </div>

          <div className="bounty-form-grid bounty-form-grid-3">
            <div className="bounty-field">
              <label htmlFor="b-offer">Part + pull bounty ($ USD)</label>
              <input
                id="b-offer"
                type="number"
                min={25}
                max={5000}
                step={5}
                required
                className="bounties-input"
                value={bountyDollars}
                onChange={(e) => setBountyDollars(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-ship">Shipping budget ($ USD)</label>
              <input
                id="b-ship"
                type="number"
                min={0}
                max={2000}
                step={5}
                required
                className="bounties-input"
                value={shippingDollars}
                onChange={(e) => setShippingDollars(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-deliv">Delivery</label>
              <Select
                items={DELIVERY_ITEMS}
                value={deliveryPreference}
                onValueChange={(value) => {
                  if (value === "ship_to_me" || value === "local_pickup" || value === "either") {
                    setDeliveryPreference(value);
                  }
                }}
              >
                <SelectTrigger id="b-deliv" className="h-9 w-full bg-background">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start">
                  <SelectGroup>
                    {DELIVERY_ITEMS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="bounty-form-grid bounty-form-grid-2">
            <div className="bounty-field">
              <label htmlFor="b-vin">Reference donor VIN (optional)</label>
              <input
                id="b-vin"
                className="bounties-input font-mono uppercase"
                maxLength={17}
                placeholder="17-character VIN if spotted in search"
                value={referenceVin}
                onChange={(e) => setReferenceVin(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="b-yard">Preferred yard (optional)</label>
              <input
                id="b-yard"
                className="bounties-input"
                maxLength={160}
                placeholder="e.g. Pick-n-Pull Austin"
                value={preferredYard}
                onChange={(e) => setPreferredYard(e.target.value)}
              />
            </div>
          </div>

          <div className="bounty-field">
            <label htmlFor="b-notes">Condition, connector, or color notes (optional)</label>
            <textarea
              id="b-notes"
              rows={3}
              maxLength={1500}
              className="bounties-textarea"
              placeholder="No broken mounting tabs, include ballast/harness pigtail if intact"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          <div className="rounded-lg border border-border bg-muted p-3 text-xs leading-relaxed">
            <strong>Fee breakdown (15% platform fee):</strong> Total{" "}
            <span className="font-mono font-semibold tabular-nums">
              {formatUsd(fees.buyerTotalCents)}
            </span>{" "}
            ·{" "}
            <span className="font-medium tabular-nums">
              {formatPullerPayout(fees.bountyCents, fees.platformFeeCents, fees.shippingCents)}
            </span>{" "}
            (platform fee{" "}
            <span className="font-mono tabular-nums">{formatUsd(fees.platformFeeCents)}</span>).
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            {signedIn ? (
              <Button type="submit" disabled={pending}>
                {pending && <Loader2 aria-hidden="true" className="animate-spin" />}
                {pending ? "Publishing" : "Publish bounty"}
              </Button>
            ) : (
              <>
                <a
                  href={`/auth/sign-in?returnTo=${encodedPostReturnTo}`}
                  onClick={persistBeforeAuth}
                  className="bounties-btn"
                >
                  Sign in to publish
                </a>
                <a
                  href={`/auth/sign-up?returnTo=${encodedPostReturnTo}`}
                  onClick={persistBeforeAuth}
                  className="bounties-btn bounties-btn-primary"
                >
                  Create account to publish
                </a>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PullerProfileDialog({
  open,
  onOpenChange,
  signedIn,
  initial,
  defaultName,
  prefill,
  stripeConnectLive,
  onSaved,
  onStatusChecked,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly signedIn: boolean;
  readonly initial: Extract<BountyBoardState["viewer"], { kind: "account" }>["pullerProfile"];
  readonly defaultName: string;
  readonly prefill: PullerPrefillInput;
  readonly stripeConnectLive: boolean;
  readonly onSaved: () => Promise<void>;
  readonly onStatusChecked: () => Promise<void>;
}) {
  const prefillYard = prefill.yard;
  const prefillCity = prefill.city;
  const prefillState = prefill.state;

  const initialFields = resolvePullerInitialFields(initial, defaultName, {
    yard: prefillYard,
    city: prefillCity,
    state: prefillState,
  });

  const [displayName, setDisplayName] = useState(initialFields.displayName);
  const [homeZip, setHomeZip] = useState(initialFields.homeZip);
  const [metroArea, setMetroArea] = useState(initialFields.metroArea);
  const [frequentYards, setFrequentYards] = useState(initialFields.frequentYards);
  const [specialties, setSpecialties] = useState(initialFields.specialties);
  const [canShip, setCanShip] = useState(initialFields.canShip);
  const [emailAlertsEnabled, setEmailAlertsEnabled] = useState(initialFields.emailAlertsEnabled);
  const [pending, setPending] = useState(false);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;

      return;
    }

    if (initial) IntentDrafts.clearPullerProfile();

    const next = resolvePullerInitialFields(
      initial,
      defaultName,
      {
        yard: prefillYard,
        city: prefillCity,
        state: prefillState,
      },
      initial ? null : IntentDrafts.readPullerProfile(),
    );

    setDisplayName(next.displayName);
    setHomeZip(next.homeZip);
    setMetroArea(next.metroArea);
    setFrequentYards(next.frequentYards);
    setSpecialties(next.specialties);
    setCanShip(next.canShip);
    setEmailAlertsEnabled(next.emailAlertsEnabled);
    hydratedRef.current = true;

    if (signedIn && !initial && (prefillYard.trim() || prefillCity.trim() || prefillState.trim())) {
      const frame = window.requestAnimationFrame(() => {
        zipInputRef.current?.focus();
      });

      return () => window.cancelAnimationFrame(frame);
    }

    return undefined;
  }, [open, signedIn, initial, defaultName, prefillYard, prefillCity, prefillState]);

  const currentDraft: PullerProfileDraft = {
    displayName,
    homeZip,
    metroArea,
    frequentYards,
    specialties,
    canShip,
    emailAlertsEnabled,
  };

  useEffect(() => {
    if (!open || !hydratedRef.current || initial) return;

    const hasUserInput = Boolean(
      displayName.trim() ||
      homeZip.trim() ||
      metroArea.trim() ||
      frequentYards.trim() ||
      specialties.trim(),
    );

    if (hasUserInput) IntentDrafts.savePullerProfile(currentDraft);
  }, [
    canShip,
    displayName,
    emailAlertsEnabled,
    frequentYards,
    homeZip,
    initial,
    metroArea,
    open,
    specialties,
  ]);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const connectPayouts = async () => {
    setConnecting(true);
    setError(null);
    const res = await startConnectOnboarding();
    setConnecting(false);

    if (!res.ok) {
      setError(res.error);

      return;
    }

    window.location.assign(res.url);
  };

  const refreshPayoutStatus = async () => {
    setConnecting(true);
    setError(null);
    const res = await syncConnectStatus();
    setConnecting(false);

    if (!res.ok) {
      setError(res.error);

      return;
    }

    setStatusNote(`Payouts: ${PAYOUT_SETUP[res.payoutStatus].label}`);
    await onStatusChecked();
  };

  const pullerReturnTo = buildPullerReturnTo({
    yard: prefillYard,
    city: prefillCity,
    state: prefillState,
  });

  const encodedReturnTo = encodeURIComponent(pullerReturnTo);

  const persistBeforeAuth = () => {
    if (!initial) IntentDrafts.savePullerProfile(currentDraft);
    IntentDrafts.savePendingReturn({ path: pullerReturnTo, action: "become_puller" });
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!signedIn) {
      persistBeforeAuth();
      window.location.assign(`/auth/sign-up?returnTo=${encodedReturnTo}`);

      return;
    }

    setPending(true);
    setError(null);

    const res = await sendBountyCommand({
      action: "save_puller_profile",
      displayName,
      homeZip,
      metroArea,
      frequentYards,
      canShip,
      emailAlertsEnabled,
      specialties: specialties.trim() || undefined,
    });

    setPending(false);

    if (!res.ok) {
      setError(res.error);

      return;
    }

    IntentDrafts.clearPullerProfile();
    IntentDrafts.clearPendingReturn();

    recordBuyerEvent({
      event: "puller_profile_saved",
      properties: {
        has_yard_prefill: prefillYard.trim().length > 0,
        is_new_profile: !initial,
      },
    });

    await onSaved();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90svh] overflow-y-auto overscroll-contain sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{initial ? "Local puller profile" : "Become a local puller"}</DialogTitle>
          <DialogDescription>
            Tell buyers which yards you visit so you can claim local pulls and get paid straight to
            your bank via Stripe.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={save} className="flex flex-col gap-4">
          {!signedIn && (
            <p className="rounded-lg border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
              Enter your yards and ZIP now. Your profile draft stays saved while you sign in or
              create a free account.
            </p>
          )}
          {error && <div className="bounty-alert bounty-alert-error">{error}</div>}

          <div className="bounty-form-grid bounty-form-grid-3">
            <div className="bounty-field">
              <label htmlFor="pp-name">Display name</label>
              <input
                id="pp-name"
                className="bounties-input"
                required
                maxLength={80}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="pp-zip">Home ZIP</label>
              <input
                ref={zipInputRef}
                id="pp-zip"
                className="bounties-input"
                required
                pattern="[0-9]{5}"
                maxLength={5}
                placeholder="78701"
                value={homeZip}
                onChange={(e) => setHomeZip(e.target.value)}
              />
            </div>
            <div className="bounty-field">
              <label htmlFor="pp-metro">Metro area</label>
              <input
                id="pp-metro"
                className="bounties-input"
                required
                placeholder="e.g. Austin, TX"
                value={metroArea}
                onChange={(e) => setMetroArea(e.target.value)}
              />
            </div>
          </div>

          <div className="bounty-field">
            <label htmlFor="pp-yards">Salvage yards you visit regularly</label>
            <textarea
              id="pp-yards"
              rows={2}
              required
              maxLength={500}
              className="bounties-textarea"
              placeholder="e.g. Wrench-A-Part Austin, LKQ Pick Your Part San Antonio"
              value={frequentYards}
              onChange={(e) => setFrequentYards(e.target.value)}
            />
          </div>

          <div className="bounty-field">
            <label htmlFor="pp-spec">Vehicle or part specialties (optional)</label>
            <input
              id="pp-spec"
              className="bounties-input"
              maxLength={500}
              placeholder="e.g. German LED headlights, 4WD drivetrains, ECUs"
              value={specialties}
              onChange={(e) => setSpecialties(e.target.value)}
            />
          </div>

          <label
            htmlFor="pp-can-ship"
            className="flex cursor-pointer items-center gap-2.5 text-sm select-none"
          >
            <Checkbox
              id="pp-can-ship"
              checked={canShip}
              onCheckedChange={(checked) => setCanShip(checked === true)}
            />
            <span>I can pack and ship pulled parts with tracking</span>
          </label>

          <label
            htmlFor="pp-email-alerts"
            className="flex cursor-pointer items-center gap-2.5 text-sm select-none"
          >
            <Checkbox
              id="pp-email-alerts"
              checked={emailAlertsEnabled}
              onCheckedChange={(checked) => setEmailAlertsEnabled(checked === true)}
            />
            <span>Email me when new requests match my yards</span>
          </label>

          {statusNote && <div className="bounty-alert bounty-alert-ok">{statusNote}</div>}

          {stripeConnectLive && initial && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3 text-sm">
              <div>
                <strong>Payouts via Stripe:</strong> {PAYOUT_SETUP[initial.payoutStatus].label}
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {PAYOUT_SETUP[initial.payoutStatus].note}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {initial.payoutStatus !== "not_started" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={connecting}
                    onClick={() => void refreshPayoutStatus()}
                  >
                    Refresh status
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={connecting}
                  onClick={() => void connectPayouts()}
                >
                  {connecting && <Loader2 aria-hidden="true" className="animate-spin" />}
                  {connecting
                    ? "Connecting"
                    : initial.payoutStatus === "enabled"
                      ? "Manage payouts"
                      : initial.payoutStatus === "not_started"
                        ? "Set up payouts"
                        : "Continue Stripe setup"}
                </Button>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            {signedIn ? (
              <Button type="submit" disabled={pending}>
                {pending && <Loader2 aria-hidden="true" className="animate-spin" />}
                {pending ? "Saving" : "Save puller profile"}
              </Button>
            ) : (
              <>
                <a
                  href={`/auth/sign-in?returnTo=${encodedReturnTo}`}
                  onClick={persistBeforeAuth}
                  className="bounties-btn"
                >
                  Sign in to save
                </a>
                <a
                  href={`/auth/sign-up?returnTo=${encodedReturnTo}`}
                  onClick={persistBeforeAuth}
                  className="bounties-btn bounties-btn-primary"
                >
                  Create account to save
                </a>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function BountyCard({
  bounty,
  highlighted,
  openOffer,
  confirming,
  signedIn,
  stripeConnectLive,
  pullerPayoutStatus,
  onOpenPullerProfile,
  onRefresh,
}: {
  readonly bounty: BountySummary;
  readonly highlighted: boolean;
  readonly openOffer: boolean;
  /** The buyer just paid, and Stripe has not told us yet. */
  readonly confirming: "checking" | "slow" | null;
  readonly signedIn: boolean;
  readonly stripeConnectLive: boolean;
  readonly pullerPayoutStatus: string | null;
  readonly onOpenPullerProfile: () => void;
  readonly onRefresh: () => Promise<void>;
}) {
  const [showOfferForm, setShowOfferForm] = useState(
    () => highlighted && openOffer && signedIn && !bounty.isBuyer,
  );

  useEffect(() => {
    if (highlighted && openOffer && signedIn && !bounty.isBuyer) setShowOfferForm(true);
  }, [bounty.isBuyer, highlighted, openOffer, signedIn]);
  const [offerDollars, setOfferDollars] = useState(String(Math.round(bounty.bountyCents / 100)));
  const [shipDollars, setShipDollars] = useState(String(Math.round(bounty.shippingCents / 100)));

  const [yardName, setYardName] = useState(
    bounty.matchingDonors[0]?.locationName ?? bounty.preferredYard ?? "",
  );

  const [etaDays, setEtaDays] = useState("3");
  const [message, setMessage] = useState("");

  const [proofNotes, setProofNotes] = useState("");
  const [uploadedProofUrl, setUploadedProofUrl] = useState(bounty.proofPhotoUrl ?? "");
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  const [carrier, setCarrier] = useState(bounty.shippingCarrier ?? "UPS");
  const [tracking, setTracking] = useState(bounty.trackingNumber ?? "");

  const [busy, setBusy] = useState(false);

  const [feedback, setFeedback] = useState<{
    readonly kind: "ok" | "error";
    readonly text: string;
  } | null>(null);

  const [confirmCancel, setConfirmCancel] = useState(false);
  const total = formatUsd(bounty.bountyCents + bounty.shippingCents);
  const pullerName = bounty.claimedByName ?? "The puller";
  const myOffer = bounty.offers.find((offer) => offer.isMine);
  const offerCount = bounty.offerCount ?? bounty.offers.length;
  const unpaid = isUnpaid(bounty.escrowStatus);

  const run = async (action: Parameters<typeof sendBountyCommand>[0], okText: string) => {
    setBusy(true);
    setFeedback(null);
    const res = await sendBountyCommand(action);
    setBusy(false);

    if (!res.ok) {
      setFeedback({ kind: "error", text: res.error });

      return;
    }

    const texts = {
      none: okText,
      refunded: `Bounty cancelled. ${total} is on its way back to your card.`,
      pending: `Bounty cancelled. Your ${total} refund has not gone through yet. We keep trying automatically.`,
    };

    setFeedback({ kind: "ok", text: texts[res.refund] });
    setShowOfferForm(false);
    setConfirmCancel(false);
    await onRefresh();
  };

  const handlePhotoChange = async (file: File | undefined) => {
    if (!file) return;
    setUploadingPhoto(true);
    setFeedback(null);
    const res = await uploadProofPhoto(bounty.id, file);
    setUploadingPhoto(false);

    if (!res.ok) {
      setFeedback({ kind: "error", text: res.error });

      return;
    }

    setUploadedProofUrl(res.url);
    setFeedback({
      kind: "ok",
      text: "Proof photo uploaded. Click Submit Proof of Pull to notify the buyer.",
    });
  };

  const handleFundEscrow = async () => {
    setBusy(true);
    setFeedback(null);
    const res = await startEscrowCheckout(bounty.id);
    setBusy(false);

    if (!res.ok) {
      setFeedback({ kind: "error", text: res.error });

      return;
    }

    window.location.assign(res.url);
  };

  const handleReleasePayout = async () => {
    setBusy(true);
    setFeedback(null);
    const res = await releaseEscrowPayout(bounty.id);
    setBusy(false);

    if (!res.ok) {
      setFeedback({ kind: "error", text: res.error });
      // The attempt may have found that Stripe switched the payout account off.
      await onRefresh();

      return;
    }

    setFeedback({
      kind: "ok",
      text: `${formatUsd(bounty.pullerPayoutCents)} is in your Stripe balance. Stripe sends it to your bank on your payout schedule.`,
    });
    await onRefresh();
  };

  const escrowLabels: Readonly<Record<BountySummary["escrowStatus"], string>> = {
    unfunded: "Not paid yet",
    checkout_pending: "Payment started",
    funded_held: "Payment held",
    ready_for_payout: "Ready for payout",
    payout_released: "Payout released",
    refunded: "Payment refunded",
  };

  const yearLabel =
    bounty.yearMin === bounty.yearMax
      ? String(bounty.yearMin)
      : `${bounty.yearMin} to ${bounty.yearMax}`;

  const locationLabel = [bounty.destinationCity, bounty.destinationState]
    .filter(Boolean)
    .join(", ");

  const payoutSummary = formatPullerPayout(
    bounty.bountyCents,
    bounty.platformFeeCents,
    bounty.shippingCents,
  );

  const offerFees = calculateBountyFees(
    parseDollarsToCents(offerDollars),
    parseDollarsToCents(shipDollars),
    DEFAULT_PLATFORM_FEE_BPS,
  );

  const metaParts = [
    locationLabel || bounty.destinationZip,
    formatDeliveryPreference(bounty.deliveryPreference),
    bounty.buyerDisplayName,
  ];

  const closestDonor = bounty.matchingDonors[0] ?? null;

  // The nearer of the buyer and the closest car. The line about cars already gives a car's distance.
  if (bounty.distanceMiles !== null && bounty.distanceMiles !== closestDonor?.distanceMiles) {
    metaParts.push(
      bounty.isBuyer || bounty.isClaimedPuller
        ? `${bounty.distanceMiles} mi away`
        : `about ${bounty.distanceMiles} mi away`,
    );
  }

  if (bounty.escrowStatus !== "unfunded") {
    metaParts.push(
      bounty.status === "cancelled" && bounty.escrowStatus === "funded_held"
        ? "Refund pending"
        : escrowLabels[bounty.escrowStatus],
    );
  }

  const donorCountLabel = `${bounty.matchingDonorCount} matching car${bounty.matchingDonorCount === 1 ? "" : "s"} in yards`;

  const closestSummary = closestDonor
    ? closestDonor.distanceMiles !== null
      ? `closest ${closestDonor.distanceMiles} mi (${closestDonor.locationName})`
      : closestDonor.locationName
    : null;

  return (
    <article
      id={`bounty-${bounty.id}`}
      className={highlighted ? "bounty-card bounty-card-highlighted" : "bounty-card"}
    >
      <div className="bounty-card-top">
        <div className="bounty-meta-line">
          <span className="bounty-status">
            <span
              aria-hidden="true"
              className={`bounty-status-dot bounty-status-dot-${bounty.status}`}
            />
            {formatBountyStatus(bounty.status)}
          </span>
          {metaParts.map((part, index) => (
            <span key={`${index}-${part}`} className="bounty-meta-item">
              <span aria-hidden="true" className="bounty-meta-sep">
                ·
              </span>
              {part}
            </span>
          ))}
        </div>

        <div className="bounty-card-head">
          <div className="min-w-0 flex-1">
            <h3 className="bounty-part-title">{bounty.partName}</h3>
            <p className="bounty-vehicle-line">
              {yearLabel} {bounty.make} {bounty.model}
              {bounty.trim ? ` ${bounty.trim}` : ""}
              {bounty.partNumber ? ` · Part # ${bounty.partNumber}` : ""}
            </p>
          </div>

          <div className="bounty-price">
            <div className="bounty-price-main tabular-nums">{formatUsd(bounty.bountyCents)}</div>
            <div className="bounty-price-sub tabular-nums">
              {bounty.shippingCents > 0
                ? `+ ${formatUsd(bounty.shippingCents)} shipping`
                : "Local / shipping TBD"}
            </div>
          </div>
        </div>

        {(bounty.notes || bounty.referenceVin) && (
          <div className="bounty-card-details">
            {bounty.notes && (
              <p className="text-muted-foreground text-sm leading-relaxed">{bounty.notes}</p>
            )}
            {bounty.referenceVin && (
              <p className="text-muted-foreground font-mono text-xs">
                Ref VIN: {bounty.referenceVin}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="bounty-donors">
        <div className="bounty-donors-summary">
          <span className="bounty-donors-text">
            <MapPin aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
            <span>
              {bounty.matchingDonorCount > 0 ? (
                <>
                  <span className="text-foreground font-medium tabular-nums">
                    {donorCountLabel}
                  </span>
                  {closestSummary ? ` · ${closestSummary}` : ""}
                </>
              ) : (
                "No exact matching cars in yards right now"
              )}
            </span>
          </span>
          <a href={searchHrefFor(bounty)} className="bounty-donors-link">
            View cars
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </a>
        </div>

        {bounty.matchingDonors.length > 0 && (
          <details className="bounty-donors-disclosure">
            <summary className="bounty-donors-toggle">
              <ChevronDown aria-hidden="true" className="bounty-donors-chevron size-3.5" />
              <span>
                Show {bounty.matchingDonors.length}{" "}
                {closestDonor === null || closestDonor.distanceMiles === null
                  ? "matching"
                  : "closest"}{" "}
                yard
                {bounty.matchingDonors.length === 1 ? "" : "s"}
              </span>
            </summary>
            <ul className="bounty-donor-rows">
              {bounty.matchingDonors.map((donor) => (
                <li key={donor.vin} className="bounty-donor-row">
                  <div className="min-w-0">
                    <div className="text-foreground truncate text-sm font-medium">
                      {donor.year} {donor.make} {donor.model}
                      {donor.trim ? ` ${donor.trim}` : ""}
                    </div>
                    <div className="text-muted-foreground truncate text-xs">
                      {donor.locationName} · {donor.locationCity}, {donor.stateAbbr}
                    </div>
                  </div>
                  <div className="text-muted-foreground flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
                    {donor.distanceMiles !== null && <span>{donor.distanceMiles} mi</span>}
                    {donor.row && <span>Row {donor.row}</span>}
                    {donor.section && <span>Sec {donor.section}</span>}
                  </div>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      {feedback && (
        <div
          role="status"
          className={
            "bounty-alert " + (feedback.kind === "error" ? "bounty-alert-error" : "bounty-alert-ok")
          }
        >
          {feedback.text}
        </div>
      )}

      {bounty.proofPhotoUrl && (
        <div className="rounded-lg border border-border bg-muted p-3">
          <p className="mb-2 flex items-center gap-1.5 text-sm font-medium">
            <Camera aria-hidden="true" className="size-4" />
            Proof of Pull uploaded by {bounty.claimedByName ?? "puller"}
          </p>
          <img
            src={bounty.proofPhotoUrl}
            alt={`Proof of pull for ${bounty.partName}`}
            className="bounty-proof-img"
          />
          {bounty.proofNotes && (
            <p className="text-muted-foreground mt-2 text-sm">{bounty.proofNotes}</p>
          )}
        </div>
      )}

      {bounty.trackingNumber && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted p-3 text-sm">
          <span className="flex items-center gap-1.5">
            <Truck aria-hidden="true" className="size-4" />
            Shipped via <strong>{bounty.shippingCarrier}</strong> · Tracking{" "}
            <code className="font-mono">{bounty.trackingNumber}</code>
          </span>
        </div>
      )}

      <div className="bounty-offers">
        {bounty.status === "open" && !signedIn && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-muted-foreground text-xs leading-relaxed tabular-nums">
              {offerCount} offer{offerCount === 1 ? "" : "s"} · {payoutSummary}
            </span>
            <a
              href={`/auth/sign-in?returnTo=${encodeURIComponent(`/bounties?bounty=${bounty.id}&action=offer`)}`}
              className="bounties-btn bounties-btn-primary"
            >
              Sign in to claim
            </a>
          </div>
        )}

        {bounty.status === "open" && signedIn && !bounty.isBuyer && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-muted-foreground text-xs leading-relaxed tabular-nums">
                {myOffer
                  ? `Your offer: ${formatUsd(myOffer.offerCents)} + ${formatUsd(myOffer.shippingCents)} shipping from ${myOffer.yardName} (${myOffer.etaDays}d)`
                  : `${offerCount} offer${offerCount === 1 ? "" : "s"} · ${payoutSummary}`}
              </span>
              <div className="flex flex-wrap gap-2">
                {myOffer && (
                  <button
                    type="button"
                    disabled={busy}
                    className="bounties-btn"
                    onClick={() =>
                      run({ action: "withdraw_offer", bountyId: bounty.id }, "Offer withdrawn.")
                    }
                  >
                    Withdraw Offer
                  </button>
                )}
                <button
                  type="button"
                  className="bounties-btn bounties-btn-primary"
                  onClick={() => setShowOfferForm((open) => !open)}
                >
                  <Wrench aria-hidden="true" className="size-4" />
                  {myOffer ? "Update Offer" : "Make Puller Offer"}
                </button>
              </div>
            </div>

            {showOfferForm && (
              <form
                className="flex flex-col gap-3 rounded-lg border border-border bg-muted p-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(
                    {
                      action: "submit_offer",
                      bountyId: bounty.id,
                      offerCents: parseDollarsToCents(offerDollars),
                      shippingCents: parseDollarsToCents(shipDollars),
                      yardName,
                      etaDays: Number(etaDays),
                      message: message.trim() || undefined,
                    },
                    "Offer submitted. The buyer has been notified.",
                  );
                }}
              >
                <div className="bounty-form-grid bounty-form-grid-3">
                  <div className="bounty-field">
                    <label>Pull bounty ($)</label>
                    <input
                      type="number"
                      min={25}
                      max={5000}
                      required
                      className="bounties-input"
                      value={offerDollars}
                      onChange={(e) => setOfferDollars(e.target.value)}
                    />
                  </div>
                  <div className="bounty-field">
                    <label>Shipping ($)</label>
                    <input
                      type="number"
                      min={0}
                      max={2000}
                      required
                      className="bounties-input"
                      value={shipDollars}
                      onChange={(e) => setShipDollars(e.target.value)}
                    />
                  </div>
                  <div className="bounty-field">
                    <label>Turnaround (days)</label>
                    <input
                      type="number"
                      min={1}
                      max={30}
                      required
                      className="bounties-input"
                      value={etaDays}
                      onChange={(e) => setEtaDays(e.target.value)}
                    />
                  </div>
                </div>
                <div className="bounty-field">
                  <label>Yard you will pull from</label>
                  <input
                    required
                    minLength={2}
                    maxLength={160}
                    className="bounties-input"
                    placeholder="e.g. Pick-n-Pull Austin"
                    value={yardName}
                    onChange={(e) => setYardName(e.target.value)}
                  />
                </div>
                <div className="bounty-field">
                  <label>Note to buyer (optional)</label>
                  <input
                    maxLength={1000}
                    className="bounties-input"
                    placeholder="Going to this yard tomorrow morning, can test before shipping"
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-muted-foreground text-xs tabular-nums">
                    {formatPullerPayout(
                      offerFees.bountyCents,
                      offerFees.platformFeeCents,
                      offerFees.shippingCents,
                    )}{" "}
                    (after 15% JYI fee).
                  </p>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      className="bounties-btn"
                      onClick={() => setShowOfferForm(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="bounties-btn bounties-btn-primary"
                    >
                      {busy && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
                      {busy ? "Sending" : "Submit Offer"}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        )}

        {bounty.status === "open" && bounty.isBuyer && (
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-sm">Incoming Puller Offers ({bounty.offers.length})</strong>
              <button
                type="button"
                disabled={busy}
                className="bounties-btn"
                onClick={() =>
                  run({ action: "cancel_bounty", bountyId: bounty.id }, "Bounty cancelled.")
                }
              >
                Cancel Bounty
              </button>
            </div>
            {bounty.offers.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                No offers yet. Local pullers browsing matching yards will appear here.
              </p>
            ) : (
              bounty.offers.map((offer) => (
                <div key={offer.id} className="bounty-offer-row">
                  <div>
                    <strong>{offer.pullerDisplayName}</strong> ·{" "}
                    <span className="font-mono font-semibold tabular-nums">
                      {formatUsd(offer.offerCents)}
                    </span>
                    {offer.shippingCents > 0 ? ` + ${formatUsd(offer.shippingCents)} shipping` : ""}
                    {" · "}
                    {offer.yardName} ({offer.etaDays}d ETA)
                    {offer.message && (
                      <p className="text-muted-foreground mt-0.5 text-xs">{offer.message}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    className="bounties-btn bounties-btn-primary"
                    onClick={() =>
                      run(
                        { action: "accept_offer", bountyId: bounty.id, offerId: offer.id },
                        `Accepted ${offer.pullerDisplayName}'s offer. They pull the part once you have paid.`,
                      )
                    }
                  >
                    Accept Offer
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {(bounty.status === "claimed" ||
          bounty.status === "pulled" ||
          bounty.status === "shipped") &&
          bounty.isBuyer &&
          stripeConnectLive &&
          unpaid &&
          confirming === null && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3">
              <div className="text-sm">
                <strong>
                  {bounty.status === "claimed"
                    ? "Pay now to lock in your puller"
                    : "Your part is pulled. Pay for it now"}
                </strong>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Total: <span className="font-mono font-semibold tabular-nums">{total}</span>. We
                  hold the payment. {pullerName} is paid only after you confirm delivery.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {canCancelBounty(bounty.status, bounty.escrowStatus) && (
                  <button
                    type="button"
                    disabled={busy}
                    className="bounties-btn"
                    onClick={() =>
                      run({ action: "cancel_bounty", bountyId: bounty.id }, "Bounty cancelled.")
                    }
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  className="bounties-btn bounties-btn-primary"
                  onClick={() => void handleFundEscrow()}
                >
                  {busy ? (
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  ) : (
                    <ShieldCheck aria-hidden="true" className="size-4" />
                  )}
                  {busy ? "Opening checkout" : `Pay ${total}`}
                </button>
              </div>
            </div>
          )}

        {bounty.isBuyer && unpaid && confirming !== null && (
          <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted p-3 text-sm">
            {confirming === "checking" && (
              <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" />
            )}
            <div role="status">
              <strong>
                {confirming === "checking"
                  ? "Confirming your payment with Stripe"
                  : "Stripe has not confirmed your payment yet"}
              </strong>
              <p className="text-muted-foreground mt-0.5 text-xs">
                {confirming === "checking"
                  ? "This usually takes a few seconds."
                  : "You do not need to pay again. Check back in a few minutes."}
              </p>
            </div>
          </div>
        )}

        {bounty.status === "claimed" && bounty.isBuyer && bounty.escrowStatus === "funded_held" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3">
            <div className="text-sm">
              <strong>{pullerName} can pull your part now</strong>
              <p className="text-muted-foreground mt-0.5 text-xs">
                We hold your {total} until you confirm delivery. The proof photo will show up here.
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              className="bounties-btn"
              onClick={() => setConfirmCancel(true)}
            >
              Cancel and refund
            </button>
            <Dialog open={confirmCancel} onOpenChange={setConfirmCancel}>
              <DialogContent className="sm:max-w-md">
                <DialogHeader>
                  <DialogTitle>Cancel and refund {total}?</DialogTitle>
                  <DialogDescription>
                    We tell the puller to stop and send the full {total} back to your card. Banks
                    usually take 5 to 10 days to show it.
                  </DialogDescription>
                </DialogHeader>
                {feedback?.kind === "error" && (
                  <div role="alert" className="bounty-alert bounty-alert-error">
                    {feedback.text}
                  </div>
                )}
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setConfirmCancel(false)}
                  >
                    Keep bounty
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        { action: "cancel_bounty", bountyId: bounty.id },
                        "Bounty cancelled.",
                      )
                    }
                  >
                    {busy && <Loader2 aria-hidden="true" className="animate-spin" />}
                    Refund {total}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        )}

        {(bounty.status === "claimed" || bounty.status === "pulled") &&
          bounty.isClaimedPuller &&
          unpaid && (
            <div className="bounty-alert">
              Wait until the buyer has paid before you pull this part. You can upload proof here
              once the payment is held, and we will tell you when it is.
            </div>
          )}

        {(bounty.status === "claimed" || bounty.status === "pulled") &&
          bounty.isClaimedPuller &&
          bounty.escrowStatus === "funded_held" && (
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted p-4">
              {bounty.status === "claimed" && (
                <div className="bounty-alert bounty-alert-ok">
                  Payment held ({payoutSummary}). Safe to pull this part and upload proof.
                </div>
              )}
              <strong className="flex items-center gap-1.5 text-sm">
                <Camera aria-hidden="true" className="size-4" />
                Puller Fulfillment: Upload Proof of Pull &amp; Tracking
              </strong>
              <div className="bounty-form-grid bounty-form-grid-2">
                <div className="bounty-field">
                  <label>Proof-of-pull photo (JPEG or PNG)</label>
                  <input
                    type="file"
                    accept="image/jpeg,image/png"
                    disabled={uploadingPhoto || busy}
                    className="bounties-input"
                    onChange={(e) => {
                      void handlePhotoChange(e.target.files?.[0]);
                    }}
                  />
                </div>
                <div className="bounty-field">
                  <label>Pull / condition notes (optional)</label>
                  <input
                    maxLength={1000}
                    className="bounties-input"
                    placeholder="Pulled clean, connectors intact"
                    value={proofNotes}
                    onChange={(e) => setProofNotes(e.target.value)}
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || uploadingPhoto || !uploadedProofUrl}
                  className="bounties-btn bounties-btn-primary"
                  onClick={() =>
                    run(
                      {
                        action: "submit_proof",
                        bountyId: bounty.id,
                        proofPhotoUrl: uploadedProofUrl,
                        proofNotes: proofNotes.trim() || undefined,
                      },
                      "Proof of pull saved and buyer notified.",
                    )
                  }
                >
                  {uploadingPhoto && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
                  {uploadingPhoto ? "Uploading photo" : "Submit Proof of Pull"}
                </button>
              </div>

              {bounty.status === "pulled" && (
                <div className="border-t border-border pt-3">
                  <div className="bounty-form-grid bounty-form-grid-3">
                    <div className="bounty-field">
                      <label>Carrier</label>
                      <input
                        className="bounties-input"
                        value={carrier}
                        onChange={(e) => setCarrier(e.target.value)}
                      />
                    </div>
                    <div className="bounty-field">
                      <label>Tracking number</label>
                      <input
                        className="bounties-input font-mono"
                        placeholder="1Z999AA10123456784"
                        value={tracking}
                        onChange={(e) => setTracking(e.target.value)}
                      />
                    </div>
                    <div className="bounty-field justify-end">
                      <button
                        type="button"
                        disabled={busy || tracking.trim().length < 4}
                        className="bounties-btn bounties-btn-primary"
                        onClick={() =>
                          run(
                            {
                              action: "submit_tracking",
                              bountyId: bounty.id,
                              shippingCarrier: carrier,
                              trackingNumber: tracking,
                            },
                            "Tracking recorded and buyer notified.",
                          )
                        }
                      >
                        Mark Shipped
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

        {(bounty.status === "pulled" || bounty.status === "shipped") &&
          bounty.isBuyer &&
          !unpaid && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-muted-foreground text-sm">
                Received your part in expected condition? Confirm delivery to complete the bounty.
              </span>
              <button
                type="button"
                disabled={busy}
                className="bounties-btn bounties-btn-primary"
                onClick={() =>
                  run({ action: "confirm_delivery", bountyId: bounty.id }, "Delivery confirmed.")
                }
              >
                <CheckCircle2 aria-hidden="true" className="size-4" />
                Confirm Delivery &amp; Complete
              </button>
            </div>
          )}

        {bounty.status === "completed" &&
          bounty.isBuyer &&
          (bounty.escrowStatus === "payout_released" ||
            bounty.escrowStatus === "ready_for_payout") && (
            <p className="text-muted-foreground text-sm">
              {bounty.escrowStatus === "payout_released"
                ? `${pullerName} has been paid. Nothing more to do.`
                : `Your payment is ready for ${pullerName}`}
            </p>
          )}

        {bounty.escrowStatus === "ready_for_payout" &&
          bounty.isClaimedPuller &&
          stripeConnectLive && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3 text-sm">
              <div>
                <strong>Payout ready: {formatUsd(bounty.pullerPayoutCents)}</strong>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {pullerPayoutStatus === "enabled"
                    ? "Send it to your Stripe balance. Stripe then pays your bank."
                    : "Finish setting up payouts with Stripe to receive it."}
                </p>
              </div>
              {pullerPayoutStatus === "enabled" ? (
                <button
                  type="button"
                  disabled={busy}
                  className="bounties-btn bounties-btn-primary"
                  onClick={() => void handleReleasePayout()}
                >
                  {busy && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
                  {busy ? "Releasing" : `Release Payout (${formatUsd(bounty.pullerPayoutCents)})`}
                </button>
              ) : (
                <button
                  type="button"
                  className="bounties-btn bounties-btn-primary"
                  onClick={onOpenPullerProfile}
                >
                  Set up payouts
                </button>
              )}
            </div>
          )}
      </div>
    </article>
  );
}

export function BountyBoardPage({
  initialState,
  prefill,
}: {
  readonly initialState: BountyBoardState | null;
  readonly prefill: Prefill;
}) {
  const [board, setBoard] = useState<BountyBoardState | null>(initialState);
  const [status, setStatus] = useState<"open" | "in_progress" | "completed" | "all">("open");
  const [mine, setMine] = useState(false);
  const [stateFilter, setStateFilter] = useState("");

  const validInitialZip = /^\d{5}$/u.test(prefill.initialZip.trim())
    ? prefill.initialZip.trim()
    : "";

  const validInitialRadius = RADIUS_ITEMS.some((item) => item.value === prefill.initialRadius)
    ? prefill.initialRadius
    : "100";

  const [q, setQ] = useState(prefill.initialQuery);
  const [zip, setZip] = useState(validInitialZip);
  const [radius, setRadius] = useState(validInitialRadius);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [showPost, setShowPost] = useState(prefill.openNew);
  const [showProfile, setShowProfile] = useState(prefill.openPuller);
  const [zipLabel, setZipLabel] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const filtersRef = useRef({
    status,
    mine,
    stateFilter,
    q,
    zip,
    radius,
  });

  filtersRef.current = { status, mine, stateFilter, q, zip, radius };

  const lastFetchedRef = useRef({
    q: prefill.initialQuery.trim(),
    zip: validInitialZip,
  });

  const requestIdRef = useRef(0);
  // The bounty someone came for or just acted on stays listed until they pick another view.
  const linkedRef = useRef(prefill.highlightBountyId);
  const linked = board?.bounties.find((bounty) => bounty.id === prefill.highlightBountyId);

  const awaitingPayment =
    prefill.paidAtCheckout === true && linked?.isBuyer === true && isUnpaid(linked.escrowStatus);

  const [paymentSlow, setPaymentSlow] = useState(false);

  const signedIn = board?.viewer.kind === "account";
  const stripeConnectLive = board?.stripeConnectLive ?? false;

  const pullerPayoutStatus =
    board?.viewer.kind === "account" ? (board.viewer.pullerProfile?.payoutStatus ?? null) : null;

  const activeSecondaryCount =
    (stateFilter ? 1 : 0) + (/^\d{5}$/u.test(zip.trim()) ? 1 : 0) + (mine ? 1 : 0);

  const reload = useCallback(
    async (overrides?: {
      readonly status?: "open" | "in_progress" | "completed" | "all";
      readonly mine?: boolean;
      readonly state?: string;
      readonly q?: string;
      readonly zip?: string;
      readonly radius?: string;
    }) => {
      const current = filtersRef.current;
      const nextStatus = overrides?.status ?? current.status;
      const nextMine = overrides?.mine ?? current.mine;
      const nextState = overrides?.state ?? current.stateFilter;
      const nextQ = (overrides?.q ?? current.q).trim();
      const nextZip = (overrides?.zip ?? current.zip).trim();
      const nextRadius = overrides?.radius ?? current.radius;
      const requestId = ++requestIdRef.current;

      lastFetchedRef.current = {
        q: nextQ,
        zip: /^\d{5}$/u.test(nextZip) ? nextZip : "",
      };

      setLoading(true);
      const params = new URLSearchParams({ status: nextStatus });

      if (overrides) linkedRef.current = "";

      if (linkedRef.current) params.set("bounty", linkedRef.current);

      if (nextMine) params.set("mine", "1");

      if (nextState) params.set("state", nextState);

      if (nextQ) params.set("q", nextQ);

      if (/^\d{5}$/u.test(nextZip)) {
        const place = await resolvePullerZip(nextZip);

        if (requestId !== requestIdRef.current) return;

        if (place) {
          params.set("lat", String(place.lat));
          params.set("lng", String(place.lng));
          params.set("radius", nextRadius);
          setZipLabel(place.label);
        }
      } else {
        setZipLabel(null);
      }

      const updated = await loadBountyBoard("?" + params.toString());

      if (requestId !== requestIdRef.current) return;

      if (updated) setBoard(updated);
      setLoading(false);
    },
    [],
  );

  useEffect(() => {
    const trimmed = q.trim();

    if (trimmed === lastFetchedRef.current.q) return;

    const timer = window.setTimeout(() => {
      void reload({ q: trimmed });
    }, 300);

    return () => window.clearTimeout(timer);
  }, [q, reload]);

  useEffect(() => {
    if (!initialState || prefill.initialQuery || validInitialZip) {
      void (async () => {
        const query = new URLSearchParams({ status: "open" });

        if (prefill.highlightBountyId) query.set("bounty", prefill.highlightBountyId);

        if (prefill.initialQuery.trim()) query.set("q", prefill.initialQuery.trim());

        if (validInitialZip) {
          const place = await resolvePullerZip(validInitialZip);

          if (place) {
            query.set("lat", String(place.lat));
            query.set("lng", String(place.lng));
            query.set("radius", validInitialRadius);
            setZipLabel(place.label);
          }
        }

        const updated = await loadBountyBoard("?" + query.toString());

        if (updated) setBoard(updated);
      })();
    }

    const params = new URLSearchParams(window.location.search);
    const connectParam = params.get("connect");
    const escrowParam = params.get("escrow");

    if (connectParam === "return" && signedIn) {
      void (async () => {
        const res = await syncConnectStatus();

        if (res.ok) {
          setBanner(
            res.payoutStatus === "enabled"
              ? "Payouts are set up. You are paid when a buyer confirms delivery."
              : "Finish setting up payouts to get paid. Choose Continue Stripe setup in your puller profile.",
          );
          await reload();
        }
      })();
    } else if (connectParam === "refresh") {
      setShowProfile(true);
      setBanner("Stripe onboarding link expired. Click Continue Stripe setup to resume.");
    } else if (escrowParam === "cancelled") {
      setBanner("You have not been charged. You can pay anytime from your bounty below.");
    }
  }, [
    initialState,
    prefill.highlightBountyId,
    prefill.initialQuery,
    reload,
    signedIn,
    validInitialRadius,
    validInitialZip,
  ]);

  useEffect(() => {
    if (!awaitingPayment || paymentSlow) return;

    let checks = 0;

    const timer = window.setInterval(() => {
      checks += 1;

      if (checks > 15) setPaymentSlow(true);
      else void reload();
    }, 2000);

    return () => window.clearInterval(timer);
  }, [awaitingPayment, paymentSlow, reload]);

  // The board puts a bounty someone acted on first. Only one opened from a link belongs there.
  const orderedBounties = (board?.bounties ?? []).toSorted(
    (a, b) =>
      Number(b.id === prefill.highlightBountyId) - Number(a.id === prefill.highlightBountyId) ||
      Number(a.createdAt < b.createdAt) - Number(a.createdAt > b.createdAt),
  );

  return (
    <main className="bounties-shell">
      <div className="bounties-hero">
        <div className="min-w-0">
          <h1 className="bounties-title">Parts-Puller Bounty Board</h1>
          <p className="bounties-lead">Pay a local puller to pull and ship a salvage part.</p>
        </div>

        <div className="bounties-actions">
          <button
            type="button"
            className="bounties-btn"
            onClick={() => {
              setShowProfile(true);
              setShowPost(false);
            }}
          >
            <Wrench aria-hidden="true" className="size-4" />
            {board?.viewer.kind === "account" && board.viewer.pullerProfile
              ? "Puller profile"
              : "Become a puller"}
          </button>
          <button
            type="button"
            className="bounties-btn bounties-btn-primary"
            onClick={() => {
              setShowPost(true);
              setShowProfile(false);
            }}
          >
            <Plus aria-hidden="true" className="size-4" />
            {signedIn ? "Post bounty" : "Sign in to post"}
          </button>
        </div>
      </div>

      {banner && (
        <div role="status" className="bounty-alert bounty-alert-ok mt-3">
          {banner}
        </div>
      )}

      <PostBountyDialog
        open={showPost}
        onOpenChange={setShowPost}
        signedIn={signedIn}
        prefill={prefill}
        onCreated={async () => {
          setShowPost(false);
          setStatus("open");
          await reload({ status: "open" });
        }}
      />

      <PullerProfileDialog
        open={showProfile}
        onOpenChange={setShowProfile}
        signedIn={signedIn}
        initial={board?.viewer.kind === "account" ? board.viewer.pullerProfile : null}
        defaultName={board?.viewer.kind === "account" ? board.viewer.displayName : ""}
        prefill={{ yard: prefill.yard, city: prefill.city, state: prefill.state }}
        stripeConnectLive={stripeConnectLive}
        onSaved={async () => {
          setShowProfile(false);
          await reload();
        }}
        onStatusChecked={() => reload()}
      />

      <form
        className="bounties-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void reload();
        }}
      >
        <div className="bounties-toolbar-search-row">
          <div className="bounties-search-wrap">
            <Search aria-hidden="true" className="bounties-search-icon size-4" />
            <input
              type="search"
              aria-label="Search bounties by part, make, or model"
              className="bounties-input bounties-search-input"
              placeholder="Search part, make, or model"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {loading ? (
              <Loader2
                aria-label="Updating bounties"
                className="bounties-search-end size-4 animate-spin"
              />
            ) : q.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search"
                className="bounties-search-clear"
                onClick={() => {
                  setQ("");
                  void reload({ q: "" });
                }}
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>

          <button
            type="button"
            aria-expanded={filtersOpen}
            aria-controls="bounties-secondary-filters"
            data-active={filtersOpen || activeSecondaryCount > 0}
            className="bounties-btn bounties-filter-toggle"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <SlidersHorizontal aria-hidden="true" className="size-4" />
            <span>Filters</span>
            {activeSecondaryCount > 0 && (
              <span className="bounties-filter-count tabular-nums">{activeSecondaryCount}</span>
            )}
          </button>
        </div>

        <div className="bounties-tabs" role="tablist" aria-label="Bounty status">
          {(
            [
              ["open", "Open"],
              ["in_progress", "In Progress"],
              ["completed", "Completed"],
              ["all", "All"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={status === value}
              data-active={status === value}
              className="bounties-tab"
              onClick={() => {
                setStatus(value);
                void reload({ status: value });
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div
          id="bounties-secondary-filters"
          data-open={filtersOpen}
          className="bounties-secondary-filters"
        >
          <Select
            items={STATE_FILTER_ITEMS}
            value={stateFilter}
            onValueChange={(value) => {
              const next = value ?? "";
              setStateFilter(next);
              void reload({ state: next });
            }}
          >
            <SelectTrigger aria-label="Filter by state" className="h-9 bg-background">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectGroup>
                {STATE_FILTER_ITEMS.map((item) => (
                  <SelectItem key={item.value || "all"} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <input
            type="text"
            inputMode="numeric"
            maxLength={5}
            placeholder="Your ZIP"
            aria-label="Puller ZIP for distance filter"
            className="bounties-input bounties-zip-input"
            value={zip}
            onChange={(e) => {
              const next = e.target.value.replace(/\D/gu, "").slice(0, 5);
              setZip(next);

              if (next.length === 5) {
                void reload({ zip: next });
              } else if (next.length === 0 && lastFetchedRef.current.zip !== "") {
                void reload({ zip: "" });
              }
            }}
          />

          <Select
            items={RADIUS_ITEMS}
            value={radius}
            onValueChange={(value) => {
              if (value === null) return;
              setRadius(value);

              if (/^\d{5}$/u.test(filtersRef.current.zip.trim())) {
                void reload({ radius: value });
              }
            }}
          >
            <SelectTrigger aria-label="Distance radius" className="h-9 bg-background">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectGroup>
                {RADIUS_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          {signedIn && (
            <label
              htmlFor="bounties-mine-filter"
              className="flex cursor-pointer items-center gap-2 px-1 text-sm select-none"
            >
              <Checkbox
                id="bounties-mine-filter"
                checked={mine}
                onCheckedChange={(checked) => {
                  const next = checked === true;
                  setMine(next);
                  void reload({ mine: next });
                }}
              />
              <span>Mine</span>
            </label>
          )}

          {activeSecondaryCount > 0 && (
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground px-1 text-xs font-medium underline underline-offset-4"
              onClick={() => {
                setStateFilter("");
                setZip("");
                setMine(false);
                void reload({ state: "", zip: "", mine: false });
              }}
            >
              Clear
            </button>
          )}
        </div>
      </form>

      {zipLabel && (
        <div className="text-muted-foreground mt-2.5 flex flex-wrap items-center gap-2 text-xs">
          <span>
            Showing bounties within {radius} miles of {zipLabel}.
          </span>
          <button
            type="button"
            className="text-foreground font-medium underline underline-offset-4"
            onClick={() => {
              setZip("");
              void reload({ zip: "" });
            }}
          >
            Clear ZIP
          </button>
        </div>
      )}

      {!board ? (
        <div className="bounties-panel text-center">
          <p className="text-muted-foreground text-sm">
            The bounty board is temporarily unavailable. Please reload in a moment.
          </p>
        </div>
      ) : orderedBounties.length === 0 ? (
        <div className="bounties-panel text-center">
          <div className="mx-auto mb-2.5 flex size-10 items-center justify-center rounded-full bg-muted">
            <Package aria-hidden="true" className="size-4" />
          </div>
          <h2 className="text-base font-semibold">No matching bounties yet</h2>
          <p className="text-muted-foreground mx-auto mt-1 max-w-md text-sm">
            Post the part you need and we link live donor cars across 459 yards.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2.5">
            <a href="/search" className="bounties-btn">
              Browse donors
            </a>
            <button
              type="button"
              className="bounties-btn bounties-btn-primary"
              onClick={() => setShowPost(true)}
            >
              <Plus aria-hidden="true" className="size-4" />
              {signedIn ? "Post a bounty" : "Sign in to post"}
            </button>
          </div>
        </div>
      ) : (
        <div className="bounties-grid">
          {orderedBounties.map((bounty) => (
            <BountyCard
              key={bounty.id}
              bounty={bounty}
              highlighted={bounty.id === prefill.highlightBountyId}
              openOffer={Boolean(prefill.openOffer)}
              confirming={
                awaitingPayment && bounty.id === linked?.id
                  ? paymentSlow
                    ? "slow"
                    : "checking"
                  : null
              }
              signedIn={signedIn}
              stripeConnectLive={stripeConnectLive}
              pullerPayoutStatus={pullerPayoutStatus}
              onOpenPullerProfile={() => {
                setShowProfile(true);
                setShowPost(false);
              }}
              onRefresh={() => {
                linkedRef.current = bounty.id;

                return reload();
              }}
            />
          ))}
        </div>
      )}

      <details className="bounties-how">
        <summary>How bounties work</summary>
        <ul>
          <li>
            Post the part, donor vehicle, and offer; live matching yard cars attach automatically.
          </li>
          <li>
            Accept a local puller offer, then review their proof-of-pull photo and tracking number.
          </li>
          <li>
            15% fee on the part bounty (shipping passes through 100%).
            {stripeConnectLive ? " We hold the payment until your part is delivered." : ""}
          </li>
        </ul>
      </details>
    </main>
  );
}
