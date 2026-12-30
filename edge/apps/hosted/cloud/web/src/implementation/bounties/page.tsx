import {
  calculateBountyFees,
  canCancelBounty,
  deliveryMethodFor,
  DEFAULT_PLATFORM_FEE_BPS,
  formatUsd,
  isHandoffOpen,
  isUnpaid,
  isWholeVehiclePartName,
  WHOLE_VEHICLE_PART_ERROR,
  type BountyBoardState,
  type BountyShippingYard,
  type BountySummary,
  type DeliveryPreference,
  type OfferTerms,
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
  ChevronDown,
  Loader2,
  MapPin,
  Package,
  Plus,
  Search,
  SlidersHorizontal,
  Wrench,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
  fetchMatchingShippingYards,
  loadBountyBoard,
  releaseEscrowPayout,
  resolvePullerZip,
  sendBountyCommand,
  startConnectOnboarding,
  startEscrowCheckout,
  syncConnectStatus,
  uploadProofPhoto,
} from "./client.ts";
import { AuthDialog } from "../auth/auth-dialog.tsx";
import "./bounties.css";
import { ContactNote, useContactGuard } from "./contact-guard.tsx";
import { ConfirmDelivery } from "./confirm-delivery.tsx";
import { BuyerTerms, PaymentQuestioned } from "./deal-terms.tsx";
import { ShippingHelp, useFreightSize } from "./freight-note.tsx";
import { HandoffCard } from "./handoff-card.tsx";
import { OfferList } from "./offer-list.tsx";
import { ProblemReport } from "./problem-report.tsx";
import { OfferForm } from "./offer-form.tsx";
import { formatPullerPayout } from "./puller-payout.ts";
import { ShippingYardsPanel } from "./shipping-yards-panel.tsx";
import { Tracking } from "./tracking.tsx";
import { parseDollarsToCents, BountySubmission } from "./submission.ts";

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
      yearMin: draft.yearMin || prefill.year,
      yearMax: draft.yearMax || prefill.year,
      make: draft.make || prefill.make,
      model: draft.model || prefill.model,
      trim: draft.trim || prefill.trim,
      referenceVin: draft.referenceVin || prefill.vin,
      preferredYard: draft.preferredYard || prefill.yard,
      destinationZip: draft.destinationZip || prefill.initialZip,
      deliveryPreference: draft.deliveryPreference,
      bountyDollars: draft.bountyDollars,
      shippingDollars: draft.deliveryPreference === "local_pickup" ? "0" : draft.shippingDollars,
      notes: draft.notes,
    };
  }

  return {
    partName: "",
    partNumber: "",
    yearMin: prefill.year,
    yearMax: prefill.year,
    make: prefill.make,
    model: prefill.model,
    trim: prefill.trim,
    referenceVin: prefill.vin,
    preferredYard: prefill.yard,
    destinationZip: prefill.initialZip,
    deliveryPreference: "ship_to_me",
    bountyDollars: "",
    shippingDollars: "",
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

function formatDeliveryPreference(preference: DeliveryPreference): string {
  if (preference === "ship_to_me") return "Ship to buyer";

  if (preference === "local_pickup") return "Local pickup";

  return "Ship or pickup";
}

/** The two people in a deal read where it stands. Everyone else only needs to know it is taken. */
function formatBountyStatus(status: BountySummary["status"], isParty: boolean): string {
  if (status === "open") return "Open";

  if (status === "claimed") return isParty ? "Offer accepted" : "Claimed";

  if (status === "pulled") return "Pulled";

  if (status === "shipped") return "Shipped";

  if (status === "completed") return "Completed";

  return "Cancelled";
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

type BountyFieldKey =
  | "partName"
  | "make"
  | "model"
  | "yearMin"
  | "yearMax"
  | "destinationZip"
  | "bountyDollars"
  | "shippingDollars"
  | "referenceVin";

export interface BountyFieldError {
  readonly field: BountyFieldKey;
  readonly message: string;
}

const BOUNTY_FIELD_ORDER: readonly BountyFieldKey[] = [
  "partName",
  "make",
  "model",
  "yearMin",
  "yearMax",
  "destinationZip",
  "bountyDollars",
  "shippingDollars",
  "referenceVin",
];

const REFERENCE_VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{11,17}$/iu;

function parseYearField(raw: string): number | null {
  const trimmed = raw.trim();

  if (!/^\d{4}$/u.test(trimmed)) return null;

  const year = Number(trimmed);

  return Number.isInteger(year) && year >= 1950 && year <= 2030 ? year : null;
}

function parseDollarField(raw: string): number | null {
  const trimmed = raw.trim();

  if (!trimmed) return null;

  const value = Number(trimmed);

  return Number.isFinite(value) ? value : null;
}

export function validateBountyDraft(draft: BountyDraft): readonly BountyFieldError[] {
  const errors: BountyFieldError[] = [];
  const partName = draft.partName.trim();

  if (!partName) {
    errors.push({
      field: "partName",
      message: "Enter the part you need, like a driver headlight or alternator.",
    });
  } else if (partName.length < 3) {
    errors.push({
      field: "partName",
      message: "Part name must be at least 3 characters.",
    });
  } else if (partName.length > 200) {
    errors.push({
      field: "partName",
      message: "Part name must be 200 characters or fewer.",
    });
  } else if (isWholeVehiclePartName(partName)) {
    errors.push({
      field: "partName",
      message: WHOLE_VEHICLE_PART_ERROR,
    });
  }

  const make = draft.make.trim();

  if (!make) {
    errors.push({
      field: "make",
      message: "Enter the vehicle make, like Ford or Honda.",
    });
  } else if (make.length > 80) {
    errors.push({
      field: "make",
      message: "Make must be 80 characters or fewer.",
    });
  }

  const model = draft.model.trim();

  if (!model) {
    errors.push({
      field: "model",
      message: "Enter the vehicle model, like F-150 or Civic.",
    });
  } else if (model.length > 120) {
    errors.push({
      field: "model",
      message: "Model must be 120 characters or fewer.",
    });
  }

  const minYear = parseYearField(draft.yearMin);

  if (minYear === null) {
    errors.push({
      field: "yearMin",
      message: "Enter a start year between 1950 and 2030.",
    });
  }

  const maxYear = parseYearField(draft.yearMax);

  if (maxYear === null) {
    errors.push({
      field: "yearMax",
      message: "Enter an end year between 1950 and 2030.",
    });
  } else if (minYear !== null && maxYear < minYear) {
    errors.push({
      field: "yearMax",
      message: "End year must be on or after start year.",
    });
  }

  if (!/^\d{5}$/u.test(draft.destinationZip.trim())) {
    errors.push({
      field: "destinationZip",
      message: "Enter a 5-digit US ZIP code.",
    });
  }

  const offer = parseDollarField(draft.bountyDollars);

  if (offer === null) {
    errors.push({
      field: "bountyDollars",
      message: "Enter your offer for the part and pull (at least $25).",
    });
  } else if (parseDollarsToCents(draft.bountyDollars) < 2500) {
    errors.push({
      field: "bountyDollars",
      message: "Offer must be at least $25.",
    });
  } else if (parseDollarsToCents(draft.bountyDollars) > 500_000) {
    errors.push({
      field: "bountyDollars",
      message: "Offer must be $5,000 or less.",
    });
  }

  const rawShipping = draft.deliveryPreference === "local_pickup" ? "0" : draft.shippingDollars;
  const shipping = parseDollarField(rawShipping);

  if (shipping === null) {
    errors.push({
      field: "shippingDollars",
      message: "Enter a shipping budget (or 0 if picking up locally).",
    });
  } else if (shipping < 0) {
    errors.push({
      field: "shippingDollars",
      message: "Shipping must be $0 or more.",
    });
  } else if (parseDollarsToCents(rawShipping) > 200_000) {
    errors.push({
      field: "shippingDollars",
      message: "Shipping must be $2,000 or less.",
    });
  }

  const vin = draft.referenceVin.trim();

  if (vin.length > 0 && !REFERENCE_VIN_PATTERN.test(vin)) {
    errors.push({
      field: "referenceVin",
      message: "Reference VIN must be 11 to 17 letters and numbers (no I, O, or Q).",
    });
  }

  return errors;
}

const describedBy = (...ids: readonly (string | undefined)[]) =>
  ids.filter(Boolean).join(" ") || undefined;

function PostBountyDialog({
  open,
  onOpenChange,
  prefill,
  stripeConnectLive,
  pending,
  error,
  signIn,
  onSubmit,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly prefill: Prefill;
  readonly stripeConnectLive: boolean;
  readonly pending: boolean;
  readonly error: string | null;
  /** The sign-in pop-up, while this form waits for it. */
  readonly signIn: ReactNode;
  readonly onSubmit: (values: BountyDraft) => void;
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
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<BountyFieldKey, string>>>({});
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [shippingYards, setShippingYards] = useState<readonly BountyShippingYard[]>([]);
  const [shippingLoading, setShippingLoading] = useState(false);
  const [shippingReadyKey, setShippingReadyKey] = useState<string | null>(null);
  const partInputRef = useRef<HTMLInputElement>(null);
  const makeInputRef = useRef<HTMLInputElement>(null);
  const modelInputRef = useRef<HTMLInputElement>(null);
  const yearMinRef = useRef<HTMLInputElement>(null);
  const yearMaxRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const offerInputRef = useRef<HTMLInputElement>(null);
  const shippingInputRef = useRef<HTMLInputElement>(null);
  const vinInputRef = useRef<HTMLInputElement>(null);
  const submitAlertRef = useRef<HTMLDivElement>(null);
  const hydratedRef = useRef(false);

  const [contactAttempted, setContactAttempted] = useState(false);
  const watch = { attempted: contactAttempted };

  const partNameGuard = useContactGuard("b-part", partName, setPartName, watch);
  const makeGuard = useContactGuard("b-make", make, setMake, watch);
  const modelGuard = useContactGuard("b-model", model, setModel, watch);

  const partNumberGuard = useContactGuard("b-partnum", partNumber, setPartNumber, {
    ...watch,
    partNumber: true,
  });

  const trimGuard = useContactGuard("b-trim", trim, setTrim, watch);
  const preferredYardGuard = useContactGuard("b-yard", preferredYard, setPreferredYard, watch);
  const notesGuard = useContactGuard("b-notes", notes, setNotes, watch);

  /** In the order they appear. The last four sit under More details. */
  const contactFields = [
    { id: "b-part", guard: partNameGuard, more: false },
    { id: "b-make", guard: makeGuard, more: false },
    { id: "b-model", guard: modelGuard, more: false },
    { id: "b-partnum", guard: partNumberGuard, more: true },
    { id: "b-trim", guard: trimGuard, more: true },
    { id: "b-yard", guard: preferredYardGuard, more: true },
    { id: "b-notes", guard: notesGuard, more: true },
  ] as const;

  const clearFieldError = (field: BountyFieldKey) => {
    setFieldErrors((current) => {
      if (!(field in current)) return current;

      const next = { ...current };
      delete next[field];

      return next;
    });
  };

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
    setFieldErrors({});
    setContactAttempted(false);
    setDetailsOpen(
      Boolean(
        restored.partNumber.trim() ||
        restored.trim.trim() ||
        restored.referenceVin.trim() ||
        restored.preferredYard.trim() ||
        restored.notes.trim(),
      ),
    );
    hydratedRef.current = true;
  }, [open, prefill]);

  useEffect(() => {
    if (!error) return;

    submitAlertRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [error]);

  const freightSize = useFreightSize(partName, `${make} ${model}`);
  const effectiveShipping = deliveryPreference === "local_pickup" ? "0" : shippingDollars;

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
    shippingDollars: effectiveShipping,
    notes,
  };

  useEffect(() => {
    if (!open || !hydratedRef.current) return;

    const hasUserInput = Boolean(
      partName.trim() ||
      partNumber.trim() ||
      yearMin.trim() ||
      yearMax.trim() ||
      make.trim() ||
      model.trim() ||
      trim.trim() ||
      referenceVin.trim() ||
      preferredYard.trim() ||
      destinationZip.trim() ||
      bountyDollars.trim() ||
      shippingDollars.trim() ||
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

  const bountyCents = parseDollarsToCents(bountyDollars);
  const shippingCents = parseDollarsToCents(effectiveShipping);
  const fees = calculateBountyFees(bountyCents, shippingCents, DEFAULT_PLATFORM_FEE_BPS);

  const trimmedMake = make.trim();
  const trimmedModel = model.trim();
  const parsedMin = Number(yearMin);
  const parsedMax = Number(yearMax);
  const cleanZip = /^\d{5}$/u.test(destinationZip.trim()) ? destinationZip.trim() : "";

  const vehicleReady =
    open &&
    trimmedMake.length > 0 &&
    trimmedModel.length > 0 &&
    Number.isInteger(parsedMin) &&
    Number.isInteger(parsedMax) &&
    parsedMin >= 1950 &&
    parsedMax <= 2030 &&
    parsedMax >= parsedMin;

  const lookupKey = vehicleReady
    ? `${trimmedMake.toLowerCase()}|${trimmedModel.toLowerCase()}|${parsedMin}|${parsedMax}|${cleanZip}`
    : null;

  useEffect(() => {
    if (!vehicleReady || !lookupKey) {
      setShippingYards([]);
      setShippingLoading(false);
      setShippingReadyKey(null);

      return;
    }

    const controller = new AbortController();
    setShippingLoading(true);

    const delayMs = shippingReadyKey === null ? 0 : 300;

    const timer = window.setTimeout(() => {
      void fetchMatchingShippingYards(
        {
          make: trimmedMake,
          model: trimmedModel,
          yearMin: parsedMin,
          yearMax: parsedMax,
          zip: cleanZip || undefined,
        },
        controller.signal,
      ).then((yards) => {
        if (controller.signal.aborted) return;
        setShippingYards(yards);
        setShippingReadyKey(lookupKey);
        setShippingLoading(false);
      });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [cleanZip, lookupKey, parsedMax, parsedMin, trimmedMake, trimmedModel, vehicleReady]);

  const fieldRefFor = (field: BountyFieldKey) => {
    switch (field) {
      case "partName":
        return partInputRef;
      case "make":
        return makeInputRef;
      case "model":
        return modelInputRef;
      case "yearMin":
        return yearMinRef;
      case "yearMax":
        return yearMaxRef;
      case "destinationZip":
        return zipInputRef;
      case "bountyDollars":
        return offerInputRef;
      case "shippingDollars":
        return shippingInputRef;
      case "referenceVin":
        return vinInputRef;
    }
  };

  /** A field inside closed details cannot take the focus, so they open before this goes on. */
  const showField = (field: HTMLElement | null, inDetails: boolean) => {
    if (inDetails) flushSync(() => setDetailsOpen(true));

    field?.scrollIntoView({ block: "center" });
    field?.focus({ preventScroll: true });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const errors = validateBountyDraft(currentDraft);
    const contact = contactFields.find(({ guard }) => guard.found);
    setContactAttempted(contact !== undefined);

    if (errors.length > 0) {
      const nextErrors: Partial<Record<BountyFieldKey, string>> = {};

      for (const item of errors) nextErrors[item.field] = item.message;

      setFieldErrors(nextErrors);

      const first = errors[0];

      if (first) {
        showField(fieldRefFor(first.field).current, first.field === "referenceVin");
      }

      return;
    }

    setFieldErrors({});

    if (contact) {
      showField(document.getElementById(contact.id), contact.more);

      return;
    }

    IntentDrafts.saveBounty(currentDraft);
    onSubmit(currentDraft);
  };

  const activeFieldErrors: BountyFieldError[] = [];

  for (const field of BOUNTY_FIELD_ORDER) {
    const message = fieldErrors[field];

    if (message) activeFieldErrors.push({ field, message });
  }

  const firstFieldError = activeFieldErrors[0];

  const submitAlert =
    error ??
    (firstFieldError
      ? activeFieldErrors.length === 1
        ? firstFieldError.message
        : `${firstFieldError.message} (${activeFieldErrors.length - 1} more ${activeFieldErrors.length - 1 === 1 ? "field" : "fields"} to fix.)`
      : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-3.5 overflow-y-auto overscroll-contain p-5 sm:max-w-[460px] sm:p-6">
        <DialogHeader className="items-center px-7 text-center">
          <DialogTitle className="text-center text-lg leading-snug font-semibold text-balance">
            Request a part
          </DialogTitle>
          <DialogDescription className="text-center text-xs leading-relaxed text-pretty sm:text-sm">
            Ask for one part. Someone nearby pulls it at the yard and ships it to you.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} noValidate className="flex flex-col gap-3">
          <div className="bounty-field" onBlur={partNameGuard.onBlur}>
            <label htmlFor="b-part">Which part?</label>
            <input
              ref={partInputRef}
              id="b-part"
              className="bounties-input"
              required
              minLength={3}
              maxLength={200}
              placeholder="Driver headlight, tailgate, alternator"
              aria-describedby={describedBy(
                partNameGuard.field["aria-describedby"],
                fieldErrors.partName ? "b-part-error b-part-help" : "b-part-help",
              )}
              aria-invalid={
                fieldErrors.partName !== undefined || partNameGuard.field["aria-invalid"]
              }
              value={partName}
              onChange={(e) => {
                setPartName(e.target.value);
                clearFieldError("partName");
              }}
            />
            <ContactNote guard={partNameGuard} audience="request" />
            {fieldErrors.partName && (
              <p id="b-part-error" className="text-destructive text-xs font-medium">
                {fieldErrors.partName}
              </p>
            )}
            <p id="b-part-help" className="text-muted-foreground text-xs">
              One part per request. We can't get you a whole vehicle.
            </p>
          </div>

          <div className="bounty-field" onBlur={makeGuard.onBlur}>
            <label htmlFor="b-make">Make</label>
            <input
              ref={makeInputRef}
              id="b-make"
              className="bounties-input"
              required
              placeholder="Ford, Honda, Toyota"
              aria-describedby={describedBy(
                makeGuard.field["aria-describedby"],
                fieldErrors.make ? "b-make-error" : undefined,
              )}
              aria-invalid={fieldErrors.make !== undefined || makeGuard.field["aria-invalid"]}
              value={make}
              onChange={(e) => {
                setMake(e.target.value);
                clearFieldError("make");
              }}
            />
            <ContactNote guard={makeGuard} audience="request" />
            {fieldErrors.make && (
              <p id="b-make-error" className="text-destructive text-xs font-medium">
                {fieldErrors.make}
              </p>
            )}
          </div>

          <div className="bounty-field" onBlur={modelGuard.onBlur}>
            <label htmlFor="b-model">Model</label>
            <input
              ref={modelInputRef}
              id="b-model"
              className="bounties-input"
              required
              placeholder="F-150, Civic, Tacoma"
              aria-describedby={describedBy(
                modelGuard.field["aria-describedby"],
                fieldErrors.model ? "b-model-error" : undefined,
              )}
              aria-invalid={fieldErrors.model !== undefined || modelGuard.field["aria-invalid"]}
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                clearFieldError("model");
              }}
            />
            <ContactNote guard={modelGuard} audience="request" />
            {fieldErrors.model && (
              <p id="b-model-error" className="text-destructive text-xs font-medium">
                {fieldErrors.model}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="bounty-field">
              <label htmlFor="b-ymin">Start year</label>
              <input
                ref={yearMinRef}
                id="b-ymin"
                type="number"
                inputMode="numeric"
                min={1950}
                max={2030}
                required
                placeholder="2015"
                aria-describedby={fieldErrors.yearMin ? "b-ymin-error" : undefined}
                aria-invalid={fieldErrors.yearMin !== undefined || undefined}
                className="bounties-input"
                value={yearMin}
                onChange={(e) => {
                  setYearMin(e.target.value);
                  clearFieldError("yearMin");
                  clearFieldError("yearMax");
                }}
              />
              {fieldErrors.yearMin && (
                <p id="b-ymin-error" className="text-destructive text-xs font-medium">
                  {fieldErrors.yearMin}
                </p>
              )}
            </div>
            <div className="bounty-field">
              <label htmlFor="b-ymax">End year</label>
              <input
                ref={yearMaxRef}
                id="b-ymax"
                type="number"
                inputMode="numeric"
                min={1950}
                max={2030}
                required
                placeholder="2018"
                aria-describedby={fieldErrors.yearMax ? "b-ymax-error" : undefined}
                aria-invalid={fieldErrors.yearMax !== undefined || undefined}
                className="bounties-input"
                value={yearMax}
                onChange={(e) => {
                  setYearMax(e.target.value);
                  clearFieldError("yearMax");
                }}
              />
              {fieldErrors.yearMax && (
                <p id="b-ymax-error" className="text-destructive text-xs font-medium">
                  {fieldErrors.yearMax}
                </p>
              )}
            </div>
          </div>

          {lookupKey && (
            <ShippingYardsPanel
              surface="post_dialog"
              yards={shippingReadyKey === lookupKey ? shippingYards : []}
              loading={shippingLoading || shippingReadyKey !== lookupKey}
              hasZip={cleanZip.length === 5}
              shownKey={lookupKey}
            />
          )}

          <div className="bounty-field">
            <label htmlFor="b-zip">Your ZIP</label>
            <input
              ref={zipInputRef}
              id="b-zip"
              className="bounties-input"
              inputMode="numeric"
              required
              pattern="[0-9]{5}"
              maxLength={5}
              placeholder="78701"
              aria-describedby={fieldErrors.destinationZip ? "b-zip-error" : undefined}
              aria-invalid={fieldErrors.destinationZip !== undefined || undefined}
              value={destinationZip}
              onChange={(e) => {
                setDestinationZip(e.target.value);
                clearFieldError("destinationZip");
              }}
            />
            {fieldErrors.destinationZip && (
              <p id="b-zip-error" className="text-destructive text-xs font-medium">
                {fieldErrors.destinationZip}
              </p>
            )}
          </div>

          <div className="bounty-field">
            <label htmlFor="b-deliv">Delivery</label>
            <Select
              items={DELIVERY_ITEMS}
              value={deliveryPreference}
              onValueChange={(value) => {
                if (value === "ship_to_me" || value === "local_pickup" || value === "either") {
                  setDeliveryPreference(value);

                  if (value === "local_pickup") {
                    setShippingDollars("0");
                    clearFieldError("shippingDollars");
                  } else if (shippingDollars === "0") {
                    setShippingDollars("");
                  }
                }
              }}
            >
              <SelectTrigger
                id="b-deliv"
                className="bg-background w-full data-[size=default]:h-11 sm:data-[size=default]:h-9"
              >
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

          <div className="bounty-field">
            <label htmlFor="b-offer">Offer for part and pull ($)</label>
            <input
              ref={offerInputRef}
              id="b-offer"
              type="number"
              inputMode="numeric"
              min={25}
              max={5000}
              step={1}
              required
              placeholder="150"
              aria-describedby={
                fieldErrors.bountyDollars ? "b-offer-error b-offer-help" : "b-offer-help"
              }
              aria-invalid={fieldErrors.bountyDollars !== undefined || undefined}
              className="bounties-input"
              value={bountyDollars}
              onChange={(e) => {
                setBountyDollars(e.target.value);
                clearFieldError("bountyDollars");
              }}
            />
            {fieldErrors.bountyDollars && (
              <p id="b-offer-error" className="text-destructive text-xs font-medium">
                {fieldErrors.bountyDollars}
              </p>
            )}
            <p id="b-offer-help" className="text-muted-foreground text-xs">
              Minimum $25.
            </p>
          </div>

          <div className="bounty-field">
            <label htmlFor="b-ship">Shipping ($)</label>
            <input
              ref={shippingInputRef}
              id="b-ship"
              type="number"
              inputMode="numeric"
              min={0}
              max={2000}
              step={1}
              required
              placeholder={
                deliveryPreference === "local_pickup" ? "0" : freightSize ? undefined : "35"
              }
              readOnly={deliveryPreference === "local_pickup"}
              aria-describedby={
                fieldErrors.shippingDollars ? "b-ship-error b-ship-help" : "b-ship-help"
              }
              aria-invalid={fieldErrors.shippingDollars !== undefined || undefined}
              className={
                "bounties-input" +
                (deliveryPreference === "local_pickup" ? " bg-muted text-muted-foreground" : "")
              }
              value={effectiveShipping}
              onChange={(e) => {
                setShippingDollars(e.target.value);
                clearFieldError("shippingDollars");
              }}
            />
            {fieldErrors.shippingDollars && (
              <p id="b-ship-error" className="text-destructive text-xs font-medium">
                {fieldErrors.shippingDollars}
              </p>
            )}
            <ShippingHelp
              id="b-ship-help"
              large={freightSize}
              preference={deliveryPreference}
              onChange={setDeliveryPreference}
            />
          </div>

          <details
            open={detailsOpen}
            onToggle={(e) => setDetailsOpen(e.currentTarget.open)}
            className="text-sm"
          >
            <summary className="text-muted-foreground hover:text-foreground cursor-pointer list-none py-1 text-xs font-medium select-none">
              <span className="inline-flex items-center gap-1.5">
                <ChevronDown
                  aria-hidden="true"
                  className={
                    "size-3.5 transition-transform duration-150 " +
                    (detailsOpen ? "rotate-180" : "")
                  }
                />
                More details (optional)
              </span>
            </summary>

            <div className="mt-2.5 flex flex-col gap-3">
              <div className="bounty-field" onBlur={partNumberGuard.onBlur}>
                <label htmlFor="b-partnum">OEM part number</label>
                <input
                  id="b-partnum"
                  className="bounties-input"
                  maxLength={80}
                  placeholder="63117419633"
                  value={partNumber}
                  onChange={(e) => setPartNumber(e.target.value)}
                  {...partNumberGuard.field}
                />
                <ContactNote guard={partNumberGuard} audience="request" />
              </div>

              <div className="bounty-field" onBlur={trimGuard.onBlur}>
                <label htmlFor="b-trim">Trim</label>
                <input
                  id="b-trim"
                  className="bounties-input"
                  placeholder="M Sport, King Ranch"
                  value={trim}
                  onChange={(e) => setTrim(e.target.value)}
                  {...trimGuard.field}
                />
                <ContactNote guard={trimGuard} audience="request" />
              </div>

              <div className="bounty-field">
                <label htmlFor="b-vin">Reference VIN</label>
                <input
                  ref={vinInputRef}
                  id="b-vin"
                  className="bounties-input font-mono uppercase"
                  maxLength={17}
                  placeholder="17-character VIN if spotted in search"
                  aria-describedby={fieldErrors.referenceVin ? "b-vin-error" : undefined}
                  aria-invalid={fieldErrors.referenceVin !== undefined || undefined}
                  value={referenceVin}
                  onChange={(e) => {
                    setReferenceVin(e.target.value);
                    clearFieldError("referenceVin");
                  }}
                />
                {fieldErrors.referenceVin && (
                  <p id="b-vin-error" className="text-destructive text-xs font-medium">
                    {fieldErrors.referenceVin}
                  </p>
                )}
              </div>

              <div className="bounty-field" onBlur={preferredYardGuard.onBlur}>
                <label htmlFor="b-yard">Preferred yard</label>
                <input
                  id="b-yard"
                  className="bounties-input"
                  maxLength={160}
                  placeholder="Pick-n-Pull Austin"
                  value={preferredYard}
                  onChange={(e) => setPreferredYard(e.target.value)}
                  {...preferredYardGuard.field}
                />
                <ContactNote guard={preferredYardGuard} audience="request" />
              </div>

              <div className="bounty-field" onBlur={notesGuard.onBlur}>
                <label htmlFor="b-notes">Condition, connector, or color notes</label>
                <textarea
                  id="b-notes"
                  rows={2}
                  maxLength={1500}
                  className="bounties-textarea"
                  placeholder="No broken tabs, include pigtail if intact"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  {...notesGuard.field}
                />
                <ContactNote guard={notesGuard} audience="request" />
              </div>
            </div>
          </details>

          {bountyCents >= 2500 && (
            <p className="text-muted-foreground text-center text-xs leading-relaxed tabular-nums">
              Total{" "}
              <span className="text-foreground font-medium">{formatUsd(fees.buyerTotalCents)}</span>{" "}
              · {formatPullerPayout(fees.bountyCents, fees.platformFeeCents, fees.shippingCents)}{" "}
              (15% fee).
            </p>
          )}

          {stripeConnectLive && (
            <p className="text-muted-foreground text-center text-xs leading-relaxed text-pretty">
              You pay nothing now. You pay after you accept an offer, and we hold the money until
              you confirm you have the part.
            </p>
          )}

          {submitAlert && (
            <div
              ref={submitAlertRef}
              role="alert"
              className="bounty-alert bounty-alert-error text-center"
            >
              {submitAlert}
            </div>
          )}

          <Button
            type="submit"
            size="lg"
            className="min-h-11 w-full transition-transform duration-150 ease-out active:scale-[0.98] sm:min-h-9"
            disabled={pending}
            aria-busy={pending}
          >
            {pending && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
            <span>Post request</span>
            {pending && <span className="sr-only">Posting request</span>}
          </Button>
        </form>
        {signIn}
      </DialogContent>
    </Dialog>
  );
}

export function shouldAutoSyncConnectStatus(input: {
  readonly signedIn: boolean;
  readonly stripeConnectLive: boolean;
  readonly pullerPayoutStatus: PayoutStatus | null;
  readonly alreadySynced: boolean;
}): boolean {
  if (input.alreadySynced || !input.signedIn || !input.stripeConnectLive) return false;

  return input.pullerPayoutStatus === "pending" || input.pullerPayoutStatus === "restricted";
}

function PullerProfileDialog({
  open,
  onOpenChange,
  signedIn,
  initial,
  defaultName,
  prefill,
  stripeConnectLive,
  resumed,
  pending,
  refusal,
  signIn,
  onSubmit,
  onStatusChecked,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly signedIn: boolean;
  readonly initial: Extract<BountyBoardState["viewer"], { kind: "account" }>["pullerProfile"];
  readonly defaultName: string;
  readonly prefill: PullerPrefillInput;
  readonly stripeConnectLive: boolean;
  /** A form submitted before signing in. It wins over the saved profile until it is sent. */
  readonly resumed: PullerProfileDraft | null;
  readonly pending: boolean;
  readonly refusal: string | null;
  /** The sign-in pop-up, while this form waits for it. */
  readonly signIn: ReactNode;
  readonly onSubmit: (values: PullerProfileDraft) => void;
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
  const zipInputRef = useRef<HTMLInputElement>(null);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;

      return;
    }

    if (initial && !resumed) IntentDrafts.clearPullerProfile();

    const next =
      resumed ??
      resolvePullerInitialFields(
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
  }, [open, signedIn, initial, defaultName, prefillYard, prefillCity, prefillState, resumed]);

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
  const [unavailableNote, setUnavailableNote] = useState<string | null>(null);

  useEffect(() => {
    if (open) setUnavailableNote(null);
  }, [open]);

  const connectPayouts = async () => {
    setConnecting(true);
    setError(null);
    setUnavailableNote(null);
    const res = await startConnectOnboarding();
    setConnecting(false);

    if (!res.ok) {
      setError(res.error);

      return;
    }

    if ("unavailable" in res) {
      setUnavailableNote(res.message);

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

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!initial) IntentDrafts.savePullerProfile(currentDraft);
    onSubmit(currentDraft);
  };

  const shownError = error ?? refusal;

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
          {shownError && (
            <div role="alert" className="bounty-alert bounty-alert-error">
              {shownError}
            </div>
          )}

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
                <strong>Payouts via Stripe:</strong>{" "}
                {unavailableNote ? "Opening soon" : PAYOUT_SETUP[initial.payoutStatus].label}
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {unavailableNote ?? PAYOUT_SETUP[initial.payoutStatus].note}
                </p>
              </div>
              {!unavailableNote && (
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
              )}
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
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending && <Loader2 aria-hidden="true" className="animate-spin" />}
              Save puller profile
            </Button>
          </DialogFooter>
        </form>
        {signIn}
      </DialogContent>
    </Dialog>
  );
}

function BountyCard({
  bounty,
  highlighted,
  openOffer,
  notice,
  frequentYards,
  canShip,
  onClaimAsGuest,
  confirming,
  signedIn,
  stripeConnectLive,
  pullerPayoutStatus,
  onOpenPullerProfile,
  onRefresh,
}: {
  readonly bounty: BountySummary;
  readonly highlighted: boolean;
  /** Someone came to make an offer here: from a link, or by signing in to claim. */
  readonly openOffer: boolean;
  readonly notice: string | null;
  readonly frequentYards: string;
  readonly canShip: boolean;
  /** Asks a guest to sign in before the offer form opens. */
  readonly onClaimAsGuest: () => void;
  /** The buyer just paid, and Stripe has not told us yet. */
  readonly confirming: "checking" | "slow" | null;
  readonly signedIn: boolean;
  readonly stripeConnectLive: boolean;
  readonly pullerPayoutStatus: string | null;
  readonly onOpenPullerProfile: () => void;
  readonly onRefresh: () => Promise<void>;
}) {
  const myOffer = bounty.offers.find((offer) => offer.isMine);
  const offerWanted = openOffer && signedIn && !bounty.isBuyer && !myOffer;
  const [showOfferForm, setShowOfferForm] = useState(offerWanted);
  // Only once: withdrawing an offer must not open the form again.
  const offerOpenedRef = useRef(offerWanted);

  useEffect(() => {
    if (!offerWanted || offerOpenedRef.current) return;

    offerOpenedRef.current = true;
    setShowOfferForm(true);
  }, [offerWanted]);
  const fieldId = useId();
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

  const [triedOffer, setTriedOffer] = useState<{
    readonly offerId: string;
    readonly terms: OfferTerms;
  } | null>(null);

  const total = formatUsd(bounty.bountyCents + bounty.shippingCents);
  const pullerName = bounty.claimedByName ?? "The puller";
  const offerCount = bounty.offerCount ?? bounty.offers.length;
  const offering = bounty.status === "open" && showOfferForm;

  // The offer form shows its own errors.
  const shownFeedback =
    feedback === null
      ? notice !== null && { kind: "ok" as const, text: notice }
      : !(offering && feedback.kind === "error") && feedback;

  const unpaid = isUnpaid(bounty.escrowStatus);
  const accepted = bounty.offers.find((offer) => offer.status === "accepted");
  const delivery = deliveryMethodFor(bounty.deliveryPreference, accepted?.deliveryMethod);
  const handoffOpen = isHandoffOpen(bounty.status, bounty.escrowStatus);

  const reported = Boolean(bounty.problemReportedAt);

  // The bank can take the money back, so nothing on the page may promise it to anyone.
  const disputed =
    Boolean(bounty.paymentDisputed) && (handoffOpen || bounty.escrowStatus === "ready_for_payout");

  const problem = handoffOpen && (bounty.isBuyer || bounty.isClaimedPuller) && (
    <ProblemReport
      bountyId={bounty.id}
      viewer={bounty.isBuyer ? "buyer" : "puller"}
      other={bounty.isBuyer ? pullerName : bounty.buyerDisplayName}
      status={bounty.status}
      delivery={delivery}
      reported={reported}
      disputed={disputed}
      onSent={onRefresh}
    />
  );

  // A shipped part can only be confirmed once it is on its way. A pickup is handed over in person.
  const canConfirm =
    handoffOpen &&
    !disputed &&
    (bounty.status === "shipped" || (bounty.status === "pulled" && delivery === "pickup"));

  const checkoutAsks =
    delivery === "ship"
      ? `The payment page asks for your address, which we show to ${pullerName} and nobody else.`
      : `The payment page asks for your phone number, so ${pullerName} can set up the pickup.`;

  const run = async (action: Parameters<typeof sendBountyCommand>[0], okText: string) => {
    setBusy(true);
    setFeedback(null);
    const res = await sendBountyCommand(action);
    setBusy(false);

    if (!res.ok) {
      setFeedback({ kind: "error", text: res.error });

      // The puller may have changed or withdrawn the offer, and the list shows how.
      if (action.action === "accept_offer") await onRefresh();

      return;
    }

    if (action.action === "submit_offer") {
      recordBuyerEvent({
        event: "bounty_offer_sent",
        properties: {
          offer_cents: action.offerCents,
          shipping_cents: action.shippingCents,
          is_update: Boolean(myOffer),
        },
      });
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
      text: "Photo uploaded. Choose Submit photo to send it to the buyer.",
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

  const metaParts = [
    locationLabel || bounty.destinationZip,
    accepted === undefined
      ? formatDeliveryPreference(bounty.deliveryPreference)
      : formatDeliveryPreference(delivery === "ship" ? "ship_to_me" : "local_pickup"),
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

  if (disputed) metaParts.push("Payment questioned");
  else if (bounty.escrowStatus !== "unfunded") {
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

  // The cars help to choose and pull a part. After that they only push the next step down.
  const showCars =
    bounty.status === "open" ||
    (bounty.isClaimedPuller ? bounty.status === "claimed" : !bounty.isBuyer);

  // The photo is the news once the part is pulled, and old news once it has shipped.
  const photoLast = bounty.status === "shipped" || bounty.status === "completed";

  const photo = bounty.proofPhotoUrl && (
    <div className="rounded-lg border border-border bg-muted p-3">
      <p className="mb-2 flex items-center gap-1.5 text-sm font-medium">
        <Camera aria-hidden="true" className="size-4" />
        Photo from {pullerName}
      </p>
      <img
        src={bounty.proofPhotoUrl}
        alt={`The pulled part: ${bounty.partName}`}
        className="bounty-proof-img"
      />
      {bounty.proofNotes && (
        <p className="text-muted-foreground mt-2 text-sm">{bounty.proofNotes}</p>
      )}
    </div>
  );

  const proofForm = (
    <div key="proof" className="flex flex-col gap-3">
      <strong className="flex items-center gap-1.5 text-sm">
        <Camera aria-hidden="true" className="size-4" />
        Photo of the pulled part
      </strong>
      <div className="bounty-form-grid bounty-form-grid-2">
        <div className="bounty-field">
          <label htmlFor={`${fieldId}-photo`}>JPEG or PNG</label>
          <input
            id={`${fieldId}-photo`}
            type="file"
            accept="image/jpeg,image/png"
            disabled={uploadingPhoto || busy}
            className="bounties-input bounties-input-touch"
            onChange={(e) => {
              void handlePhotoChange(e.target.files?.[0]);
            }}
          />
        </div>
        <div className="bounty-field">
          <label htmlFor={`${fieldId}-proof-notes`}>Condition notes (optional)</label>
          <input
            id={`${fieldId}-proof-notes`}
            maxLength={1000}
            className="bounties-input bounties-input-touch"
            placeholder="Pulled clean, connectors intact"
            value={proofNotes}
            onChange={(e) => setProofNotes(e.target.value)}
          />
        </div>
      </div>
      <button
        type="button"
        disabled={busy || uploadingPhoto || !uploadedProofUrl}
        className={
          "bounties-btn bounties-btn-touch" +
          (bounty.status === "claimed" ? " bounties-btn-primary" : "")
        }
        onClick={() =>
          run(
            {
              action: "submit_proof",
              bountyId: bounty.id,
              proofPhotoUrl: uploadedProofUrl,
              proofNotes: proofNotes.trim() || undefined,
            },
            "Photo sent to the buyer.",
          )
        }
      >
        {uploadingPhoto && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
        {uploadingPhoto ? "Uploading photo" : "Submit photo"}
      </button>
    </div>
  );

  return (
    <article
      id={`bounty-${bounty.id}`}
      tabIndex={-1}
      className={
        "outline-none " + (highlighted ? "bounty-card bounty-card-highlighted" : "bounty-card")
      }
    >
      <div className="bounty-card-top">
        <div className="bounty-meta-line">
          <span className="bounty-status">
            <span
              aria-hidden="true"
              className={`bounty-status-dot bounty-status-dot-${bounty.status}`}
            />
            {formatBountyStatus(bounty.status, bounty.isBuyer || bounty.isClaimedPuller)}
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
                : accepted === undefined
                  ? "Local / shipping TBD"
                  : delivery === "pickup"
                    ? "Local pickup"
                    : "Shipping included"}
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

      {showCars && (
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
                {bounty.matchingDonors.map((donor, index) => (
                  <li key={donor.id ?? donor.vin ?? `donor-${index}`} className="bounty-donor-row">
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
      )}

      {shownFeedback && (
        <div
          role="status"
          className={
            "bounty-alert " +
            (shownFeedback.kind === "error" ? "bounty-alert-error" : "bounty-alert-ok")
          }
        >
          {shownFeedback.text}
        </div>
      )}

      {!photoLast && photo}

      {bounty.trackingNumber && (
        <Tracking
          carrier={bounty.shippingCarrier ?? "Carrier"}
          trackingNumber={bounty.trackingNumber}
        />
      )}

      <div className="bounty-offers">
        {bounty.status === "open" && !bounty.isBuyer && (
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
                    className="bounties-btn bounties-btn-touch"
                    onClick={() =>
                      run({ action: "withdraw_offer", bountyId: bounty.id }, "Offer withdrawn.")
                    }
                  >
                    Withdraw offer
                  </button>
                )}
                <button
                  type="button"
                  className="bounties-btn bounties-btn-primary bounties-btn-touch"
                  onClick={() => (signedIn ? setShowOfferForm((open) => !open) : onClaimAsGuest())}
                >
                  <Wrench aria-hidden="true" className="size-4" />
                  {myOffer ? "Update offer" : "Claim"}
                </button>
              </div>
            </div>

            {showOfferForm && (
              <OfferForm
                bounty={bounty}
                myOffer={myOffer ?? null}
                frequentYards={frequentYards}
                canShip={canShip}
                payoutsReady={pullerPayoutStatus === "enabled"}
                showTerms={stripeConnectLive}
                busy={busy}
                error={feedback?.kind === "error" ? feedback.text : null}
                onCancel={() => setShowOfferForm(false)}
                onSubmit={(offer) =>
                  void run(
                    { action: "submit_offer", bountyId: bounty.id, ...offer },
                    "Offer submitted. The buyer has been notified.",
                  )
                }
              />
            )}
          </div>
        )}

        {bounty.status === "open" && bounty.isBuyer && (
          <div className="flex flex-col gap-2.5">
            {bounty.offers.length > 0 && (
              <h4 className="text-sm font-semibold">Offers ({bounty.offers.length})</h4>
            )}
            {bounty.offers.length === 0 ? (
              <ShippingYardsPanel
                surface="open_bounty"
                yards={bounty.shippingYards ?? []}
                loading={false}
                hasZip={/^\d{5}$/u.test(bounty.destinationZip)}
                shownKey={bounty.id}
                prefix="No offers yet."
              />
            ) : (
              <OfferList
                offers={bounty.offers}
                preference={bounty.deliveryPreference}
                tried={triedOffer}
                busy={busy}
                onAccept={(offer, terms) => {
                  setTriedOffer({ offerId: offer.id, terms });
                  void run(
                    {
                      action: "accept_offer",
                      bountyId: bounty.id,
                      offerId: offer.id,
                      seenOffer: terms,
                    },
                    `Accepted ${offer.pullerDisplayName}'s offer. They pull the part once you have paid.`,
                  );
                }}
              />
            )}
            {bounty.offers.length > 0 && stripeConnectLive && <BuyerTerms puller={null} />}
            <button
              type="button"
              disabled={busy}
              className="quiet-action"
              onClick={() =>
                run({ action: "cancel_bounty", bountyId: bounty.id }, "Bounty cancelled.")
              }
            >
              Cancel this bounty
            </button>
          </div>
        )}

        {(bounty.status === "claimed" ||
          bounty.status === "pulled" ||
          bounty.status === "shipped") &&
          bounty.isBuyer &&
          stripeConnectLive &&
          unpaid &&
          confirming === null && (
            <div className="deal-step">
              <strong>
                {bounty.status === "claimed"
                  ? `Pay ${total} so ${pullerName} can pull your part`
                  : "Your part is pulled. Pay for it now"}
              </strong>
              {bounty.status === "claimed" ? (
                <BuyerTerms puller={pullerName}>{checkoutAsks}</BuyerTerms>
              ) : (
                <p className="text-muted-foreground">
                  We hold your {total}. {pullerName} is paid only after you confirm you have the
                  part. {checkoutAsks}
                </p>
              )}
              <div className="deal-actions">
                <button
                  type="button"
                  disabled={busy}
                  aria-busy={busy}
                  className="bounties-btn bounties-btn-primary bounties-btn-touch"
                  onClick={() => void handleFundEscrow()}
                >
                  {busy && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
                  Pay {total}
                </button>
                {canCancelBounty(bounty.status, bounty.escrowStatus) && (
                  <button
                    type="button"
                    disabled={busy}
                    className="bounties-btn bounties-btn-touch"
                    onClick={() =>
                      run({ action: "cancel_bounty", bountyId: bounty.id }, "Bounty cancelled.")
                    }
                  >
                    Cancel
                  </button>
                )}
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

        {disputed && (bounty.isBuyer || bounty.isClaimedPuller) && (
          <PaymentQuestioned
            viewer={bounty.isBuyer ? "buyer" : "puller"}
            puller={pullerName}
            status={bounty.status}
          />
        )}

        {bounty.status === "claimed" && bounty.isBuyer && handoffOpen && !disputed && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3">
            <div className="text-sm">
              <strong>{pullerName} can pull your part now</strong>
              <p className="text-muted-foreground mt-0.5 text-xs">
                We hold your {total}. The photo of the pulled part shows up here. Until then you can
                still cancel.
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              className="bounties-btn bounties-btn-touch"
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
            <div className="deal-step">
              <strong>Wait until the buyer has paid</strong>
              <p className="text-muted-foreground">
                Do not pull the part until we tell you the money is held. Then you see{" "}
                {delivery === "ship" ? "where to send the part" : "how to reach the buyer"} and can
                upload your photo here.
              </p>
            </div>
          )}

        {bounty.isClaimedPuller && handoffOpen && (
          <div className="puller-steps">
            {bounty.status === "claimed" && !disputed && (
              <div key="held" className="bounty-alert bounty-alert-ok">
                <strong>The payment is held. You can pull the part.</strong> You get{" "}
                {formatUsd(bounty.pullerPayoutCents)}
                {bounty.shippingCents > 0 ? ", shipping included" : ""}. Post the photo as soon as
                it is off: after that, the buyer cannot cancel.
              </div>
            )}
            {bounty.status === "claimed" && !disputed && proofForm}
            {bounty.status === "shipped" && !disputed && (
              <div key="waiting" className="deal-step">
                <strong>You are paid when {bounty.buyerDisplayName} confirms</strong>
                <p className="text-muted-foreground">
                  They confirm here once they have the part.{" "}
                  {pullerPayoutStatus === "enabled"
                    ? `Then we send you ${formatUsd(bounty.pullerPayoutCents)}.`
                    : `Finish setting up payouts in your puller profile, so we can send you ${formatUsd(bounty.pullerPayoutCents)} then.`}
                </p>
              </div>
            )}
            {!disputed && (
              <HandoffCard
                key="handoff"
                bountyId={bounty.id}
                viewer="puller"
                delivery={delivery}
                shipped={bounty.status === "shipped"}
              />
            )}
            {bounty.status === "pulled" && delivery === "ship" && !disputed && (
              <div key="tracking" className="flex flex-col gap-3">
                <div className="bounty-form-grid bounty-form-grid-2">
                  <div className="bounty-field">
                    <label htmlFor={`${fieldId}-carrier`}>Carrier</label>
                    <input
                      id={`${fieldId}-carrier`}
                      className="bounties-input bounties-input-touch"
                      value={carrier}
                      onChange={(e) => setCarrier(e.target.value)}
                    />
                  </div>
                  <div className="bounty-field">
                    <label htmlFor={`${fieldId}-tracking`}>Tracking number</label>
                    <input
                      id={`${fieldId}-tracking`}
                      aria-describedby={`${fieldId}-tracking-help`}
                      className="bounties-input bounties-input-touch font-mono"
                      autoCapitalize="characters"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="1Z999AA10123456784"
                      value={tracking}
                      onChange={(e) => setTracking(e.target.value)}
                    />
                    <p id={`${fieldId}-tracking-help`} className="text-muted-foreground text-xs">
                      Needed before you can mark it as shipped.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy || tracking.trim().length < 4}
                  className="bounties-btn bounties-btn-primary bounties-btn-touch"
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
                  Mark as shipped
                </button>
              </div>
            )}
            {bounty.status === "pulled" && delivery === "pickup" && !disputed && (
              <p key="meet" className="text-muted-foreground text-sm">
                Once {bounty.buyerDisplayName} has the part, they confirm it here.{" "}
                {pullerPayoutStatus === "enabled"
                  ? "Then we send your payout."
                  : "Finish setting up payouts in your puller profile, so we can send your payout then."}
              </p>
            )}
            {bounty.status === "pulled" && !disputed && (
              <details key="replace" className="text-sm">
                <summary className="puller-replace">Replace the photo</summary>
                <div className="pt-2">{proofForm}</div>
              </details>
            )}
            <div key="problem">{problem}</div>
          </div>
        )}

        {bounty.isBuyer && handoffOpen && bounty.status !== "claimed" && !disputed && (
          <div className="deal-step">
            <strong>
              {canConfirm
                ? "Do you have the part, and is it right?"
                : `${pullerName} has your part and still has to ship it`}
            </strong>
            <p className="text-muted-foreground">
              {canConfirm
                ? `Until you say so, we hold the money and ${pullerName} is not paid.${reported ? "" : " If something is wrong, do not confirm. Tell us instead."}`
                : "You can confirm here once it is marked as shipped."}
            </p>
            {canConfirm && (
              <ConfirmDelivery
                puller={pullerName}
                total={total}
                payout={formatUsd(bounty.pullerPayoutCents)}
                pickup={delivery === "pickup"}
                reported={reported}
                busy={busy}
                error={feedback?.kind === "error" ? feedback.text : null}
                onConfirm={() =>
                  void run(
                    { action: "confirm_delivery", bountyId: bounty.id },
                    `Confirmed. ${pullerName} gets ${formatUsd(bounty.pullerPayoutCents)}.`,
                  )
                }
              />
            )}
            {problem}
          </div>
        )}

        {bounty.escrowStatus === "refunded" && bounty.isBuyer && bounty.status !== "cancelled" && (
          <p className="text-muted-foreground text-sm">
            Your {total} was refunded. There is nothing left to do here.
          </p>
        )}

        {bounty.isBuyer && handoffOpen && !disputed && (
          <HandoffCard
            bountyId={bounty.id}
            viewer="buyer"
            delivery={delivery}
            shipped={bounty.status === "shipped"}
          />
        )}

        {bounty.isBuyer && (bounty.status === "claimed" || disputed) && problem}

        {bounty.status === "completed" &&
          bounty.isBuyer &&
          !disputed &&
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
          !disputed &&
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
                  {busy ? "Releasing" : `Release payout (${formatUsd(bounty.pullerPayoutCents)})`}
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

      {photoLast && photo}
    </article>
  );
}

/** Why someone is asked to sign in, and so what happens right after. */
type SignInReason =
  | { readonly next: "open_offer"; readonly bountyId: string }
  | { readonly next: "send_form"; readonly submission: BountySubmission };

type SendingForm =
  | { readonly state: "sending"; readonly submission: BountySubmission }
  | { readonly state: "refused"; readonly submission: BountySubmission; readonly error: string };

/** A form opened by its link was sent, so a reload must not open it again. */
function forgetFormLink() {
  const url = new URL(window.location.href);
  const opensForm = url.searchParams.has("action") || url.searchParams.has("new");

  if (opensForm) window.history.replaceState(window.history.state, "", url.pathname);
}

const SIGN_IN_COPY = {
  offer: {
    title: "Claim this bounty",
    description: "Create a free account or sign in, then make your offer.",
    finish: "continue",
  },
  post: {
    title: "Publish your bounty",
    description: "Create a free account or sign in. Your bounty is published right after.",
    finish: "publish",
  },
  profile: {
    title: "Save your puller profile",
    description: "Create a free account or sign in. Your profile is saved right after.",
    finish: "save",
  },
} as const;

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
  const viewerProfile = board?.viewer.kind === "account" ? board.viewer.pullerProfile : null;
  const [signInFor, setSignInFor] = useState<SignInReason | null>(null);
  const [sending, setSending] = useState<SendingForm | null>(null);
  const [claimingId, setClaimingId] = useState("");

  const [notice, setNotice] = useState<{
    readonly bountyId: string;
    readonly text: string;
  } | null>(null);

  const stripeConnectLive = board?.stripeConnectLive ?? false;
  const autoSyncedConnectRef = useRef(false);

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
      /** Keeps this bounty listed in the new view. */
      readonly bounty?: string;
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

      if (overrides) linkedRef.current = overrides.bounty ?? "";

      if (linkedRef.current) params.set("bounty", linkedRef.current);

      if (nextMine) params.set("mine", "1");

      if (nextState) params.set("state", nextState);

      if (nextQ) params.set("q", nextQ);

      if (/^\d{5}$/u.test(nextZip)) {
        const place = await resolvePullerZip(nextZip);

        if (requestId !== requestIdRef.current) return null;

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

      if (requestId !== requestIdRef.current) return null;

      if (updated) setBoard(updated);
      setLoading(false);

      return updated;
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

        if (linkedRef.current) query.set("bounty", linkedRef.current);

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
      autoSyncedConnectRef.current = true;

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
    } else if (params.has("error") && prefill.openOffer && !signedIn) {
      setBanner("Discord sign-in did not finish. Choose Claim to try again.");
    } else if (escrowParam === "cancelled") {
      setBanner("You have not been charged. You can pay anytime from your bounty below.");
    }
  }, [
    initialState,
    prefill.initialQuery,
    prefill.openOffer,
    reload,
    signedIn,
    validInitialRadius,
    validInitialZip,
  ]);

  useEffect(() => {
    if (
      !shouldAutoSyncConnectStatus({
        signedIn,
        stripeConnectLive,
        pullerPayoutStatus,
        alreadySynced: autoSyncedConnectRef.current,
      })
    ) {
      return;
    }

    autoSyncedConnectRef.current = true;
    const previousStatus = pullerPayoutStatus;

    void (async () => {
      const res = await syncConnectStatus();

      if (res.ok && res.payoutStatus !== previousStatus) {
        await reload();
      }
    })();
  }, [pullerPayoutStatus, reload, signedIn, stripeConnectLive]);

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

  const profilePrefill = { yard: prefill.yard, city: prefill.city, state: prefill.state };

  const refuse = (submission: BountySubmission, error: string) =>
    setSending({ state: "refused", submission, error });

  /** Sends a form that was already taken from storage, so it can only be sent once. */
  const send = async (submission: BountySubmission, cameAsGuest: boolean) => {
    setSending({ state: "sending", submission });

    if (cameAsGuest) {
      const fresh = await reload();

      if (!fresh)
        return refuse(
          submission,
          "The bounty board did not answer, so nothing was sent. Try again.",
        );

      if (fresh.viewer.kind === "guest")
        return refuse(submission, "You are not signed in, so nothing was sent. Submit it again.");

      if (submission.form.kind === "profile" && fresh.viewer.pullerProfile)
        return refuse(
          submission,
          "This account already has a puller profile. Save again to replace it with these details.",
        );
    }

    BountySubmission.sending(submission);
    const res = await sendBountyCommand(BountySubmission.command(submission));

    if (res.ok || res.answered) BountySubmission.answered();

    if (!res.ok) return refuse(submission, res.error);

    IntentDrafts.clearPendingReturn();
    forgetFormLink();

    if (submission.form.kind === "post") {
      IntentDrafts.clearBounty();
      recordBuyerEvent({
        event: "bounty_posted",
        properties: {
          delivery_preference: submission.form.values.deliveryPreference,
          bounty_cents: parseDollarsToCents(submission.form.values.bountyDollars),
          shipping_cents: parseDollarsToCents(submission.form.values.shippingDollars),
          has_preferred_yard: submission.form.values.preferredYard.trim().length > 0,
          has_reference_vin: submission.form.values.referenceVin.trim().length > 0,
        },
      });
      setShowPost(false);
      setStatus("open");
      setNotice({
        bountyId: res.id,
        text: "Request posted. We don't have many pullers yet, so you may not get an offer.",
      });
      await reload({ status: "open", bounty: res.id });
    } else {
      IntentDrafts.clearPullerProfile();
      recordBuyerEvent({
        event: "puller_profile_saved",
        properties: {
          has_yard_prefill: prefill.yard.trim().length > 0,
          is_new_profile: !viewerProfile,
        },
      });
      setShowProfile(false);
      setBanner("Puller profile saved.");
      await reload();
    }

    setSending(null);
  };

  const submitForm = (form: BountySubmission["form"]) => {
    if (sending?.state === "sending") return;

    const submission = BountySubmission.hold(form);
    setSending(null);

    if (signedIn) void takeAndSend(submission, false);
    else setSignInFor({ next: "send_form", submission });
  };

  const takeAndSend = async (submission: BountySubmission, cameAsGuest: boolean) => {
    if (await BountySubmission.take(submission)) return send(submission, cameAsGuest);

    setBanner("This was already sent from another tab.");
    await reload();
  };

  /** What signing in was for. Moving a step before or after signing in only changes this. */
  const afterSignIn = async (reason: SignInReason) => {
    if (reason.next === "send_form") {
      setSignInFor(null);

      return takeAndSend(reason.submission, true);
    }

    const { bountyId } = reason;
    linkedRef.current = bountyId;
    const updated = await reload();
    const bounty = updated?.bounties.find(({ id }) => id === bountyId);

    if (bounty) {
      const text = bounty.isBuyer
        ? "This is your own bounty."
        : bounty.offers.some((offer) => offer.isMine)
          ? "You already made an offer on this bounty."
          : bounty.status === "open"
            ? null
            : "This bounty is no longer open for offers.";

      if (text === null) setClaimingId(bountyId);
      else {
        setNotice({ bountyId, text });
        // The button that opened the pop-up may be gone, so read on from the bounty itself.
        window.requestAnimationFrame(() => document.getElementById(`bounty-${bountyId}`)?.focus());
      }
    }

    setSignInFor(null);
  };

  const resumedRef = useRef(false);

  // Back from Discord or the full sign-in page. Only a form this tab left with is ever sent.
  useEffect(() => {
    if (resumedRef.current) return;

    resumedRef.current = true;
    void BountySubmission.takeReturning().then((returned) => {
      if (!returned) return;

      const { submission, expired } = returned;

      if (submission.form.kind === "post") {
        IntentDrafts.saveBounty(submission.form.values);
        setShowPost(true);
      } else setShowProfile(true);

      if (expired)
        refuse(
          submission,
          "This form is more than an hour old, so it was not sent. Check it and submit it again.",
        );
      else void send(submission, true);
    });
  }, []);

  const signInCopy =
    signInFor?.next === "send_form"
      ? SIGN_IN_COPY[signInFor.submission.form.kind]
      : SIGN_IN_COPY.offer;

  const signInDialog = signInFor && (
    <AuthDialog
      {...signInCopy}
      returnTo={
        signInFor.next === "open_offer"
          ? `/bounties?bounty=${signInFor.bountyId}&action=offer`
          : signInFor.submission.form.kind === "post"
            ? buildPostBountyReturnTo(prefill)
            : buildPullerReturnTo(profilePrefill)
      }
      onSignedIn={() => afterSignIn(signInFor)}
      onLeave={() => {
        if (signInFor.next === "send_form") BountySubmission.leave(signInFor.submission);
      }}
      onCancel={() => {
        if (signInFor.next === "send_form") BountySubmission.discard(signInFor.submission);
        setSignInFor(null);
      }}
    />
  );

  const waitingForm = signInFor?.next === "send_form" ? signInFor.submission.form.kind : null;

  const formState = (kind: "post" | "profile") => {
    const mine = sending?.submission.form.kind === kind ? sending : null;

    return {
      pending: mine?.state === "sending",
      error: mine?.state === "refused" ? mine.error : null,
      signIn: waitingForm === kind ? signInDialog : null,
    };
  };

  const closeForm = (show: (open: boolean) => void) => (open: boolean) => {
    show(open);

    if (!open && sending?.state === "refused") setSending(null);
  };

  const postState = formState("post");
  const profileState = formState("profile");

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
            Post bounty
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
        onOpenChange={closeForm(setShowPost)}
        prefill={prefill}
        stripeConnectLive={stripeConnectLive}
        {...postState}
        onSubmit={(values) => submitForm({ kind: "post", values })}
      />

      <PullerProfileDialog
        open={showProfile}
        onOpenChange={closeForm(setShowProfile)}
        signedIn={signedIn}
        initial={viewerProfile}
        defaultName={board?.viewer.kind === "account" ? board.viewer.displayName : ""}
        prefill={profilePrefill}
        stripeConnectLive={stripeConnectLive}
        resumed={
          sending?.submission.form.kind === "profile" ? sending.submission.form.values : null
        }
        pending={profileState.pending}
        refusal={profileState.error}
        signIn={profileState.signIn}
        onSubmit={(values) => submitForm({ kind: "profile", values })}
        onStatusChecked={async () => void (await reload())}
      />

      {signInFor?.next === "open_offer" && signInDialog}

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
              ["in_progress", "In progress"],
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
            Post the part you need and we link live cars across hundreds of salvage yards.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2.5">
            <a href="/search" className="bounties-btn">
              Browse vehicles
            </a>
            <button
              type="button"
              className="bounties-btn bounties-btn-primary"
              onClick={() => setShowPost(true)}
            >
              <Plus aria-hidden="true" className="size-4" />
              Post bounty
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
              openOffer={
                bounty.id === claimingId ||
                (prefill.openOffer === true && bounty.id === prefill.highlightBountyId)
              }
              notice={notice?.bountyId === bounty.id ? notice.text : null}
              frequentYards={viewerProfile?.frequentYards ?? ""}
              canShip={viewerProfile?.canShip ?? true}
              onClaimAsGuest={() => setSignInFor({ next: "open_offer", bountyId: bounty.id })}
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
              onRefresh={async () => {
                linkedRef.current = bounty.id;
                setNotice(null);
                await reload();
              }}
            />
          ))}
        </div>
      )}

      <details className="bounties-how">
        <summary>How bounties work</summary>
        <ul>
          <li>Post the part, vehicle, and offer; live matching yard cars attach automatically.</li>
          <li>
            Accept a local puller offer, then review their proof-of-pull photo and tracking number.
          </li>
          <li>
            15% fee on the part bounty (shipping passes through 100%).
            {stripeConnectLive ? " We hold the payment until you confirm you have the part." : ""}
          </li>
        </ul>
      </details>
    </main>
  );
}
