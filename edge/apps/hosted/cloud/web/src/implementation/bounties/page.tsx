import {
  calculateBountyFees,
  DEFAULT_PLATFORM_FEE_BPS,
  formatUsd,
  type BountyBoardState,
  type BountySummary,
  type DeliveryPreference,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Badge } from "@junkyard-index/marketing/ui/badge";
import {
  ArrowUpRight,
  Camera,
  CheckCircle2,
  MapPin,
  Package,
  Plus,
  Search,
  ShieldCheck,
  Truck,
  Wrench,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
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
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly trim: string;
  readonly vin: string;
  readonly yard: string;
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

function parseDollarsToCents(raw: string): number {
  const num = Number(raw);

  if (!Number.isFinite(num) || num < 0) return 0;

  return Math.round(num * 100);
}

function searchHrefFor(bounty: BountySummary): string {
  const params = new URLSearchParams({
    q: `${bounty.make} ${bounty.model}`,
    minYear: String(bounty.yearMin),
    maxYear: String(bounty.yearMax),
  });

  return "/search?" + params.toString();
}

function PostBountyPanel({
  prefill,
  onCancel,
  onCreated,
}: {
  readonly prefill: Prefill;
  readonly onCancel: () => void;
  readonly onCreated: () => Promise<void>;
}) {
  const [partName, setPartName] = useState("");
  const [partNumber, setPartNumber] = useState("");
  const [yearMin, setYearMin] = useState(prefill.year || "2015");
  const [yearMax, setYearMax] = useState(prefill.year || "2018");
  const [make, setMake] = useState(prefill.make);
  const [model, setModel] = useState(prefill.model);
  const [trim, setTrim] = useState(prefill.trim);
  const [referenceVin, setReferenceVin] = useState(prefill.vin);
  const [preferredYard, setPreferredYard] = useState(prefill.yard);
  const [destinationZip, setDestinationZip] = useState("");
  const [deliveryPreference, setDeliveryPreference] = useState<DeliveryPreference>("ship_to_me");
  const [bountyDollars, setBountyDollars] = useState("175");
  const [shippingDollars, setShippingDollars] = useState("35");
  const [notes, setNotes] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fees = calculateBountyFees(
    parseDollarsToCents(bountyDollars),
    parseDollarsToCents(shippingDollars),
    DEFAULT_PLATFORM_FEE_BPS,
  );

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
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

    await onCreated();
  };

  return (
    <form className="bounties-panel" onSubmit={submit}>
      <div className="bounty-card-head">
        <div>
          <h2 className="text-lg font-semibold">Post a Parts-Puller Bounty</h2>
          <p className="text-muted-foreground text-sm">
            We automatically attach live matching donor vehicles from our 459-yard index so local
            pullers can see exact yards and rows near them.
          </p>
        </div>
        <button type="button" className="bounties-btn" onClick={onCancel}>
          Close
        </button>
      </div>

      {error && <div className="bounty-alert bounty-alert-error mt-4">{error}</div>}

      <div className="bounty-form-grid bounty-form-grid-2 mt-4">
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

      <div className="bounty-form-grid bounty-form-grid-3 mt-4">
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

      <div className="bounty-form-grid bounty-form-grid-3 mt-4">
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

      <div className="bounty-form-grid bounty-form-grid-3 mt-4">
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
          <select
            id="b-deliv"
            className="bounties-select"
            value={deliveryPreference}
            onChange={(e) => {
              const v = e.target.value;

              if (v === "ship_to_me" || v === "local_pickup" || v === "either")
                setDeliveryPreference(v);
            }}
          >
            <option value="ship_to_me">Ship to me</option>
            <option value="local_pickup">Local pickup</option>
            <option value="either">Shipping or local pickup</option>
          </select>
        </div>
      </div>

      <div className="bounty-form-grid bounty-form-grid-2 mt-4">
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

      <div className="bounty-field mt-4">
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

      <div className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-muted p-3 text-sm">
        <div>
          <strong>Transparent middleman split (15% platform fee):</strong> Total offer{" "}
          <span className="font-mono font-semibold">{formatUsd(fees.buyerTotalCents)}</span> (Puller
          receives{" "}
          <span className="font-mono font-semibold">{formatUsd(fees.pullerPayoutCents)}</span>{" "}
          including shipping; Junkyard Index fee{" "}
          <span className="font-mono">{formatUsd(fees.platformFeeCents)}</span>).
        </div>
        <button type="submit" disabled={pending} className="bounties-btn bounties-btn-primary">
          {pending ? "Posting..." : "Publish Bounty"}
        </button>
      </div>
    </form>
  );
}

function PullerProfilePanel({
  initial,
  defaultName,
  stripeConnectLive,
  onClose,
  onSaved,
}: {
  readonly initial: Extract<BountyBoardState["viewer"], { kind: "account" }>["pullerProfile"];
  readonly defaultName: string;
  readonly stripeConnectLive: boolean;
  readonly onClose: () => void;
  readonly onSaved: () => Promise<void>;
}) {
  const [displayName, setDisplayName] = useState(initial?.displayName ?? defaultName);
  const [homeZip, setHomeZip] = useState(initial?.homeZip ?? "");
  const [metroArea, setMetroArea] = useState(initial?.metroArea ?? "");
  const [frequentYards, setFrequentYards] = useState(initial?.frequentYards ?? "");
  const [specialties, setSpecialties] = useState(initial?.specialties ?? "");
  const [canShip, setCanShip] = useState(initial?.canShip ?? true);
  const [pending, setPending] = useState(false);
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

    setStatusNote(`Stripe Express payout status: ${res.payoutStatus.replace("_", " ")}`);
    await onSaved();
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setError(null);

    const res = await sendBountyCommand({
      action: "save_puller_profile",
      displayName,
      homeZip,
      metroArea,
      frequentYards,
      canShip,
      specialties: specialties.trim() || undefined,
    });

    setPending(false);

    if (!res.ok) {
      setError(res.error);

      return;
    }

    await onSaved();
  };

  return (
    <form className="bounties-panel" onSubmit={save}>
      <div className="bounty-card-head">
        <div>
          <h2 className="text-lg font-semibold">Local Puller Profile</h2>
          <p className="text-muted-foreground text-sm">
            Register your home metro and yards so buyers trust your offers. Stripe Connect Express
            payouts will connect directly to this profile once enabled.
          </p>
        </div>
        <button type="button" className="bounties-btn" onClick={onClose}>
          Close
        </button>
      </div>

      {error && <div className="bounty-alert bounty-alert-error mt-4">{error}</div>}

      <div className="bounty-form-grid bounty-form-grid-3 mt-4">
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

      <div className="bounty-field mt-4">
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

      <div className="bounty-field mt-4">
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

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={canShip} onChange={(e) => setCanShip(e.target.checked)} />
          <span>I can pack and ship pulled parts with tracking</span>
        </label>
        <button type="submit" disabled={pending} className="bounties-btn bounties-btn-primary">
          {pending ? "Saving..." : "Save Puller Profile"}
        </button>
      </div>

      {statusNote && <div className="bounty-alert bounty-alert-ok mt-4">{statusNote}</div>}

      {stripeConnectLive && initial && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3 text-sm">
          <div>
            <strong>Stripe Connect Express Payouts:</strong>{" "}
            <span className="font-mono">{initial.payoutStatus.replace("_", " ")}</span>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {initial.payoutStatus === "enabled"
                ? "Verified for direct transfers when buyers confirm delivery."
                : "Complete Stripe Express identity and bank onboarding to receive automatic payouts."}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {initial.payoutStatus !== "not_started" && (
              <button
                type="button"
                disabled={connecting}
                className="bounties-btn"
                onClick={() => void refreshPayoutStatus()}
              >
                Refresh Status
              </button>
            )}
            <button
              type="button"
              disabled={connecting}
              className="bounties-btn bounties-btn-primary"
              onClick={() => void connectPayouts()}
            >
              {connecting
                ? "Opening Stripe..."
                : initial.payoutStatus === "enabled"
                  ? "Manage Payout Account"
                  : initial.payoutStatus === "not_started"
                    ? "Connect Stripe Express"
                    : "Continue Stripe Setup"}
            </button>
          </div>
        </div>
      )}
    </form>
  );
}

function BountyCard({
  bounty,
  signedIn,
  stripeConnectLive,
  pullerPayoutStatus,
  onOpenPullerProfile,
  onRefresh,
}: {
  readonly bounty: BountySummary;
  readonly signedIn: boolean;
  readonly stripeConnectLive: boolean;
  readonly pullerPayoutStatus: string | null;
  readonly onOpenPullerProfile: () => void;
  readonly onRefresh: () => Promise<void>;
}) {
  const [showOfferForm, setShowOfferForm] = useState(false);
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

  const myOffer = bounty.offers.find((offer) => offer.isMine);

  const run = async (action: Parameters<typeof sendBountyCommand>[0], okText: string) => {
    setBusy(true);
    setFeedback(null);
    const res = await sendBountyCommand(action);
    setBusy(false);

    if (!res.ok) {
      setFeedback({ kind: "error", text: res.error });

      return;
    }

    setFeedback({ kind: "ok", text: okText });
    setShowOfferForm(false);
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

      return;
    }

    setFeedback({
      kind: "ok",
      text: `Payout released to your Stripe Express account (${res.transferId}).`,
    });
    await onRefresh();
  };

  const escrowLabels: Readonly<Record<BountySummary["escrowStatus"], string>> = {
    unfunded: "Escrow unfunded",
    checkout_pending: "Escrow checkout pending",
    funded_held: "Escrow funded (held)",
    ready_for_payout: "Ready for payout",
    payout_released: "Payout released",
    refunded: "Escrow refunded",
  };

  const yearLabel =
    bounty.yearMin === bounty.yearMax
      ? String(bounty.yearMin)
      : `${bounty.yearMin} to ${bounty.yearMax}`;

  const locationLabel = [bounty.destinationCity, bounty.destinationState]
    .filter(Boolean)
    .join(", ");

  return (
    <article className="bounty-card">
      <div className="bounty-card-head">
        <div className="min-w-0 flex-1">
          <div className="bounty-badges">
            <span className={`bounty-pill bounty-pill-${bounty.status}`}>
              {bounty.status.replace("_", " ")}
            </span>
            {bounty.escrowStatus !== "unfunded" && (
              <Badge variant="secondary">{escrowLabels[bounty.escrowStatus]}</Badge>
            )}
            <Badge variant="outline">
              {bounty.deliveryPreference === "local_pickup" ? "Local pickup" : "Ship or pickup"}
            </Badge>
            {bounty.distanceMiles !== null && (
              <Badge variant="secondary">{bounty.distanceMiles} mi from ZIP</Badge>
            )}
          </div>
          <h3 className="text-lg font-semibold leading-snug">{bounty.partName}</h3>
          <p className="text-muted-foreground mt-1 text-sm">
            <strong>
              {yearLabel} {bounty.make} {bounty.model}
              {bounty.trim ? ` ${bounty.trim}` : ""}
            </strong>
            {bounty.partNumber ? ` · Part # ${bounty.partNumber}` : ""}
            {" · "}
            Dest: {locationLabel || bounty.destinationZip} ({bounty.destinationZip}){" · "}Posted by{" "}
            {bounty.buyerDisplayName}
          </p>
          {bounty.notes && (
            <p className="text-muted-foreground mt-2 text-sm leading-relaxed">{bounty.notes}</p>
          )}
          {bounty.referenceVin && (
            <p className="mt-1 font-mono text-xs text-muted-foreground">
              Ref VIN: {bounty.referenceVin}
            </p>
          )}
        </div>

        <div className="bounty-price-box">
          <div className="bounty-price-main">{formatUsd(bounty.bountyCents)}</div>
          <div className="bounty-price-sub">
            {bounty.shippingCents > 0
              ? `+ ${formatUsd(bounty.shippingCents)} shipping`
              : "Shipping TBD / local"}
          </div>
          <div className="bounty-price-sub">
            Puller net: <strong>{formatUsd(bounty.pullerPayoutCents)}</strong> (15% JYI fee)
          </div>
        </div>
      </div>

      <div className="bounty-donors">
        <div className="bounty-donors-head">
          <span className="flex items-center gap-1.5">
            <MapPin aria-hidden="true" className="size-4" />
            {bounty.matchingDonorCount > 0
              ? `${bounty.matchingDonorCount} live matching donor${bounty.matchingDonorCount === 1 ? "" : "s"} currently in salvage yards`
              : "No exact live donor vehicles indexed right now"}
          </span>
          <a
            href={searchHrefFor(bounty)}
            className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4"
          >
            Open in Search
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </a>
        </div>
        {bounty.matchingDonors.length > 0 && (
          <div className="bounty-donor-list">
            {bounty.matchingDonors.map((donor) => (
              <div key={donor.vin} className="bounty-donor-item">
                <div className="font-medium">
                  {donor.year} {donor.make} {donor.model}
                  {donor.trim ? ` ${donor.trim}` : ""}
                </div>
                <div className="text-muted-foreground">
                  {donor.locationName} ({donor.locationCity}, {donor.stateAbbr})
                </div>
                <div className="mt-0.5 flex flex-wrap gap-2 font-mono text-xs text-muted-foreground">
                  {donor.distanceMiles !== null && <span>{donor.distanceMiles} mi</span>}
                  {donor.row && <span>Row {donor.row}</span>}
                  {donor.section && <span>Sec {donor.section}</span>}
                </div>
              </div>
            ))}
          </div>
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
            <span className="text-muted-foreground text-sm">
              {bounty.offers.length} puller offer{bounty.offers.length === 1 ? "" : "s"} submitted
            </span>
            <a
              href="/auth/sign-in?returnTo=%2Fbounties"
              className="bounties-btn bounties-btn-primary"
            >
              Sign in to Claim or Make Offer
            </a>
          </div>
        )}

        {bounty.status === "open" && signedIn && !bounty.isBuyer && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-muted-foreground text-sm">
                {myOffer
                  ? `Your offer: ${formatUsd(myOffer.offerCents)} + ${formatUsd(myOffer.shippingCents)} shipping from ${myOffer.yardName} (${myOffer.etaDays}d)`
                  : `${bounty.offers.length} puller offer${bounty.offers.length === 1 ? "" : "s"} so far`}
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
                className="rounded-lg border border-border bg-muted p-4 space-y-3"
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
                    {busy ? "Sending..." : "Submit Offer"}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {bounty.status === "open" && bounty.isBuyer && (
          <div className="space-y-2.5">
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
                    <span className="font-mono font-semibold">{formatUsd(offer.offerCents)}</span>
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
                        `Accepted ${offer.pullerDisplayName}'s offer. They have been notified to pull the part.`,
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

        {bounty.status === "claimed" &&
          bounty.isBuyer &&
          stripeConnectLive &&
          (bounty.escrowStatus === "unfunded" || bounty.escrowStatus === "checkout_pending") && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3">
              <div className="text-sm">
                <strong>Fund Stripe Escrow to Lock Puller Commitment</strong>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Total held in Junkyard Index escrow:{" "}
                  <span className="font-mono font-semibold">
                    {formatUsd(bounty.bountyCents + bounty.shippingCents)}
                  </span>{" "}
                  (released to {bounty.claimedByName ?? "puller"} only after proof of pull and
                  delivery confirmation).
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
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
                <button
                  type="button"
                  disabled={busy}
                  className="bounties-btn bounties-btn-primary"
                  onClick={() => void handleFundEscrow()}
                >
                  <ShieldCheck aria-hidden="true" className="size-4" />
                  {busy
                    ? "Opening Checkout..."
                    : `Fund Escrow (${formatUsd(bounty.bountyCents + bounty.shippingCents)})`}
                </button>
              </div>
            </div>
          )}

        {(bounty.status === "claimed" || bounty.status === "pulled") && bounty.isClaimedPuller && (
          <div className="space-y-3 rounded-lg border border-border bg-muted p-4">
            {stripeConnectLive && bounty.status === "claimed" && (
              <div
                className={
                  "bounty-alert " + (bounty.escrowStatus === "funded_held" ? "bounty-alert-ok" : "")
                }
              >
                {bounty.escrowStatus === "funded_held"
                  ? `Escrow funded (${formatUsd(bounty.pullerPayoutCents)} net payout held). Safe to pull this part and upload proof.`
                  : "Waiting for the buyer to fund Stripe escrow before pulling. You will be notified as soon as funds clear."}
              </div>
            )}
            <strong className="flex items-center gap-1.5 text-sm">
              <Camera aria-hidden="true" className="size-4" />
              Puller Fulfillment: Upload Proof of Pull &amp; Tracking
            </strong>
            <div className="bounty-form-grid bounty-form-grid-2">
              <div className="bounty-field">
                <label>Proof-of-pull photo (JPEG or PNG, max 4 MB)</label>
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
                {uploadingPhoto ? "Uploading photo..." : "Submit Proof of Pull"}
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

        {(bounty.status === "pulled" || bounty.status === "shipped") && bounty.isBuyer && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-muted-foreground text-sm">
              Received your part in expected condition? Confirm delivery to complete the bounty.
            </span>
            <button
              type="button"
              disabled={busy}
              className="bounties-btn bounties-btn-primary"
              onClick={() =>
                run(
                  { action: "confirm_delivery", bountyId: bounty.id },
                  bounty.escrowStatus === "funded_held"
                    ? "Delivery confirmed. Puller payout release triggered."
                    : "Delivery confirmed. Bounty completed.",
                )
              }
            >
              <CheckCircle2 aria-hidden="true" className="size-4" />
              Confirm Delivery &amp; Complete
            </button>
          </div>
        )}

        {bounty.escrowStatus === "ready_for_payout" &&
          bounty.isClaimedPuller &&
          stripeConnectLive && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted p-3 text-sm">
              <div>
                <strong>Payout ready: {formatUsd(bounty.pullerPayoutCents)}</strong>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {pullerPayoutStatus === "enabled"
                    ? "Transfer your net payout directly to your connected Stripe Express account."
                    : "Connect your Stripe Express payout account to receive your transfer."}
                </p>
              </div>
              {pullerPayoutStatus === "enabled" ? (
                <button
                  type="button"
                  disabled={busy}
                  className="bounties-btn bounties-btn-primary"
                  onClick={() => void handleReleasePayout()}
                >
                  {busy
                    ? "Releasing..."
                    : `Release Payout (${formatUsd(bounty.pullerPayoutCents)})`}
                </button>
              ) : (
                <button
                  type="button"
                  className="bounties-btn bounties-btn-primary"
                  onClick={onOpenPullerProfile}
                >
                  Connect Stripe Express to Claim Payout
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
  const [q, setQ] = useState("");
  const [zip, setZip] = useState("");
  const [radius, setRadius] = useState("100");
  const [loading, setLoading] = useState(false);
  const [showPost, setShowPost] = useState(prefill.openNew);
  const [showProfile, setShowProfile] = useState(false);
  const [zipLabel, setZipLabel] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const signedIn = board?.viewer.kind === "account";
  const stripeConnectLive = board?.stripeConnectLive ?? false;

  const pullerPayoutStatus =
    board?.viewer.kind === "account" ? (board.viewer.pullerProfile?.payoutStatus ?? null) : null;

  useEffect(() => {
    if (!initialState) {
      void (async () => {
        const updated = await loadBountyBoard("?status=open");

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
              ? "Stripe Connect Express payouts are now enabled on your puller profile."
              : `Stripe Connect onboarding updated (${res.payoutStatus.replace("_", " ")}).`,
          );
          const updated = await loadBountyBoard("?status=open");

          if (updated) setBoard(updated);
        }
      })();
    } else if (connectParam === "refresh") {
      setShowProfile(true);
      setBanner("Stripe onboarding link expired. Click Continue Stripe Setup to resume.");
    } else if (escrowParam === "funded") {
      setBanner(
        "Escrow checkout completed. Your bounty updates to Escrow Funded as soon as Stripe confirms payment.",
      );
    } else if (escrowParam === "cancelled") {
      setBanner("Escrow checkout was cancelled. You can retry funding anytime from your bounty.");
    }
  }, [initialState, signedIn]);

  const reload = async (overrides?: {
    readonly status?: "open" | "in_progress" | "completed" | "all";
    readonly mine?: boolean;
    readonly state?: string;
    readonly q?: string;
    readonly zip?: string;
    readonly radius?: string;
  }) => {
    const nextStatus = overrides?.status ?? status;
    const nextMine = overrides?.mine ?? mine;
    const nextState = overrides?.state ?? stateFilter;
    const nextQ = overrides?.q ?? q;
    const nextZip = overrides?.zip ?? zip;
    const nextRadius = overrides?.radius ?? radius;

    setLoading(true);
    const params = new URLSearchParams({ status: nextStatus });

    if (nextMine) params.set("mine", "1");

    if (nextState) params.set("state", nextState);

    if (nextQ.trim()) params.set("q", nextQ.trim());

    if (/^\d{5}$/u.test(nextZip.trim())) {
      const place = await resolvePullerZip(nextZip.trim());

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

    if (updated) setBoard(updated);
    setLoading(false);
  };

  return (
    <main className="bounties-shell">
      <div className="bounties-hero">
        <div className="min-w-0">
          <Badge variant="secondary" className="h-auto max-w-full whitespace-normal text-left">
            <ShieldCheck aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
            Middleman Marketplace (15% platform fee)
          </Badge>
          <h1 className="bounties-title">Parts-Puller Bounty Board</h1>
          <p className="bounties-lead">
            Post a bounty for the exact salvage part you need. Every bounty automatically surfaces
            live matching donor vehicles across our 459-yard index so verified local pullers can
            claim pulls, upload proof photos, and ship with tracking.
          </p>
        </div>

        <div className="bounties-actions">
          {signedIn ? (
            <>
              <button
                type="button"
                className="bounties-btn"
                onClick={() => {
                  setShowProfile((open) => !open);
                  setShowPost(false);
                }}
              >
                <Wrench aria-hidden="true" className="size-4" />
                {board.viewer.kind === "account" && board.viewer.pullerProfile
                  ? "Puller Profile"
                  : "Become a Puller"}
              </button>
              <button
                type="button"
                className="bounties-btn bounties-btn-primary"
                onClick={() => {
                  setShowPost((open) => !open);
                  setShowProfile(false);
                }}
              >
                <Plus aria-hidden="true" className="size-4" />
                Post a Bounty
              </button>
            </>
          ) : (
            <a
              href="/auth/sign-in?returnTo=%2Fbounties%3Fnew%3D1"
              className="bounties-btn bounties-btn-primary"
            >
              <Plus aria-hidden="true" className="size-4" />
              Sign in to Post a Bounty
            </a>
          )}
        </div>
      </div>

      <div className="bounties-stats">
        <div className="bounties-stat">
          <div className="bounties-stat-figure">{board?.counts.open ?? 0}</div>
          <div className="bounties-stat-label">Open bounties</div>
        </div>
        <div className="bounties-stat">
          <div className="bounties-stat-figure">{board?.counts.inProgress ?? 0}</div>
          <div className="bounties-stat-label">Claimed / in fulfillment</div>
        </div>
        <div className="bounties-stat">
          <div className="bounties-stat-figure">{board?.counts.completed ?? 0}</div>
          <div className="bounties-stat-label">Completed pulls</div>
        </div>
        <div className="bounties-stat">
          <div className="bounties-stat-figure">
            {(board?.counts.totalVehiclesIndexed ?? 0).toLocaleString("en-US")}
          </div>
          <div className="bounties-stat-label">Live donor vehicles matched</div>
        </div>
      </div>

      <div className="bounties-flow">
        <div className="bounties-flow-step">
          <strong>1. Post bounty + live donor match</strong>
          Every bounty checks live salvage inventory and shows pullers which local yards have the
          donor car right now.
        </div>
        <div className="bounties-flow-step">
          <strong>2. Puller offer + proof-of-pull photo</strong>
          Compare offers by price, yard, and ETA. Assigned pullers upload photo proof of the pulled
          part and shipping tracking.
        </div>
        <div className="bounties-flow-step">
          <strong>3. Middleman coordination (Stripe Connect ready)</strong>
          15% transparent fee on the part bounty.{" "}
          {board?.stripeConnectLive
            ? "Funds are held in Stripe escrow until delivery."
            : "Coordination, offers, and proof-of-pull are live today; automated Stripe Connect escrow activates soon."}
        </div>
      </div>

      {banner && (
        <div role="status" className="bounty-alert bounty-alert-ok mb-4">
          {banner}
        </div>
      )}

      {showPost && signedIn && (
        <PostBountyPanel
          prefill={prefill}
          onCancel={() => setShowPost(false)}
          onCreated={async () => {
            setShowPost(false);
            setStatus("open");
            await reload({ status: "open" });
          }}
        />
      )}

      {showProfile && board?.viewer.kind === "account" && (
        <PullerProfilePanel
          initial={board.viewer.pullerProfile}
          defaultName={board.viewer.displayName}
          stripeConnectLive={stripeConnectLive}
          onClose={() => setShowProfile(false)}
          onSaved={async () => {
            setShowProfile(false);
            await reload();
          }}
        />
      )}

      <form
        className="bounties-filters"
        onSubmit={(e) => {
          e.preventDefault();
          void reload();
        }}
      >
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

        <input
          type="search"
          className="bounties-input flex-1"
          placeholder="Search part, make, or model (e.g. BMW headlight)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />

        <select
          aria-label="Filter by state"
          className="bounties-select"
          value={stateFilter}
          onChange={(e) => {
            setStateFilter(e.target.value);
            void reload({ state: e.target.value });
          }}
        >
          <option value="">All states</option>
          {US_STATES.map((abbr) => (
            <option key={abbr} value={abbr}>
              {abbr}
            </option>
          ))}
        </select>

        <input
          type="text"
          inputMode="numeric"
          maxLength={5}
          placeholder="Your ZIP"
          aria-label="Puller ZIP for distance filter"
          className="bounties-input w-24"
          value={zip}
          onChange={(e) => setZip(e.target.value)}
        />

        <select
          aria-label="Distance radius"
          className="bounties-select"
          value={radius}
          onChange={(e) => setRadius(e.target.value)}
        >
          <option value="25">25 mi</option>
          <option value="50">50 mi</option>
          <option value="100">100 mi</option>
          <option value="250">250 mi</option>
        </select>

        {signedIn && (
          <label className="flex items-center gap-1.5 text-sm">
            <input
              type="checkbox"
              checked={mine}
              onChange={(e) => {
                setMine(e.target.checked);
                void reload({ mine: e.target.checked });
              }}
            />
            <span>Mine</span>
          </label>
        )}

        <button type="submit" disabled={loading} className="bounties-btn">
          <Search aria-hidden="true" className="size-4" />
          {loading ? "Filtering..." : "Filter"}
        </button>
      </form>

      {zipLabel && (
        <p className="text-muted-foreground mt-2 text-xs">
          Showing bounties within {radius} miles of {zipLabel} and sorting live donor yards by
          distance.
        </p>
      )}

      {!board ? (
        <div className="bounties-panel text-center">
          <p className="text-muted-foreground text-sm">
            The bounty board is temporarily unavailable. Please reload in a moment.
          </p>
        </div>
      ) : board.bounties.length === 0 ? (
        <div className="bounties-panel text-center">
          <div className="mx-auto mb-3 flex size-11 items-center justify-center rounded-full bg-muted">
            <Package aria-hidden="true" className="size-5" />
          </div>
          <h2 className="text-lg font-semibold">No bounties match these filters yet</h2>
          <p className="text-muted-foreground mx-auto mt-2 max-w-lg text-sm leading-relaxed">
            Need a specific headlight, module, transmission, or trim piece pulled from a salvage
            yard? Post a real bounty and we will immediately link live donor cars across 459 yards.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            {signedIn ? (
              <button
                type="button"
                className="bounties-btn bounties-btn-primary"
                onClick={() => setShowPost(true)}
              >
                <Plus aria-hidden="true" className="size-4" />
                Post the First Bounty
              </button>
            ) : (
              <a
                href="/auth/sign-in?returnTo=%2Fbounties%3Fnew%3D1"
                className="bounties-btn bounties-btn-primary"
              >
                Sign in to Post a Bounty
              </a>
            )}
            <a href="/search" className="bounties-btn">
              Browse Live Donor Vehicles
            </a>
          </div>
        </div>
      ) : (
        <div className="bounties-grid">
          {board.bounties.map((bounty) => (
            <BountyCard
              key={bounty.id}
              bounty={bounty}
              signedIn={signedIn}
              stripeConnectLive={stripeConnectLive}
              pullerPayoutStatus={pullerPayoutStatus}
              onOpenPullerProfile={() => {
                setShowProfile(true);
                setShowPost(false);
              }}
              onRefresh={() => reload()}
            />
          ))}
        </div>
      )}
    </main>
  );
}
