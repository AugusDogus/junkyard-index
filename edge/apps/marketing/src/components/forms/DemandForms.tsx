import { CircleAlert, CircleCheck, Loader2, Send, Wrench, Zap } from "lucide-react";
import { useEffect, useState, type SubmitEvent } from "react";
import { cn } from "cn";
import { buttonVariants } from "../ui/button-variants.ts";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select.tsx";
import { loadAccountEmail } from "./submit.ts";
import { submitDemand, type DemandKind } from "./demand-submit.ts";

const labelClass = "flex items-center gap-2 text-sm leading-none font-medium select-none";

const controlClass =
  "placeholder:text-muted-foreground border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 dark:bg-input/30 w-full min-w-0 rounded-lg border px-3 text-base transition-colors outline-none focus-visible:ring-3 pointer-fine:md:text-sm disabled:pointer-events-none disabled:opacity-50";

const selectTriggerClass =
  "border-input bg-background dark:bg-input/30 h-9 w-full min-w-0 overflow-hidden rounded-lg px-3 text-sm font-normal [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate";

const proRoleItems = [
  { value: "parts_flipper", label: "Parts flipper" },
  { value: "mobile_puller", label: "Mobile puller" },
  { value: "auto_shop", label: "Auto shop" },
  { value: "enthusiast", label: "Enthusiast" },
  { value: "other", label: "Other" },
] as const;

const proPriceItems = [
  { value: "29_mo", label: "$29 / month" },
  { value: "39_mo", label: "$39 / month" },
  { value: "49_mo", label: "$49 / month" },
  { value: "unsure", label: "Not sure yet" },
] as const;

const proFeatureItems = [
  { value: "vin_filters", label: "VIN spec filters (trim, AWD/4WD, engine, trans)" },
  { value: "instant_alerts", label: "Instant arrival alerts (webhook, Discord, email)" },
  { value: "bulk_watchlists", label: "Bulk watchlists (50+ donor models)" },
  { value: "high_value_feed", label: "Fresh high-value arrivals feed (2015+, Euro, 4WD)" },
  { value: "csv_export", label: "CSV / JSON pull-list export (VIN & row)" },
] as const;

const pullBudgetItems = [
  { value: "under_150", label: "Under $150" },
  { value: "150_350", label: "$150 to $350" },
  { value: "350_750", label: "$350 to $750" },
  { value: "750_plus", label: "$750+" },
  { value: "unsure", label: "Not sure yet" },
] as const;

const pullDeliveryItems = [
  { value: "ship_to_me", label: "Ship to my address" },
  { value: "local_pickup", label: "Local pickup near the yard" },
  { value: "either", label: "Either shipping or local pickup" },
] as const;

type SubmissionState = { kind: "idle" | "pending" } | Awaited<ReturnType<typeof submitDemand>>;

function useAccountEmail() {
  const [accountEmail, setAccountEmail] = useState("");
  const [editedEmail, setEditedEmail] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadAccountEmail(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && value) setAccountEmail(value);
      })
      .catch(() => {
        /* Visitors can always enter an email manually. */
      });

    return () => controller.abort();
  }, []);

  return {
    email: editedEmail ?? accountEmail,
    setEmail: setEditedEmail,
    resetEmail: () => setEditedEmail(null),
  };
}

export function ProWaitlistForm({
  sourcePage = "pro",
}: {
  readonly sourcePage?: "pro" | "pricing" | "search";
}) {
  const [state, setState] = useState<SubmissionState>({ kind: "idle" });
  const [role, setRole] = useState("parts_flipper");
  const [targetPrice, setTargetPrice] = useState("39_mo");
  const [topFeature, setTopFeature] = useState("vin_filters");
  const { email, setEmail, resetEmail } = useAccountEmail();

  const onSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (state.kind === "pending") return;
    const fields = new FormData(event.currentTarget);
    setState({ kind: "pending" });
    const next = await submitDemand("pro-waitlist", fields);

    if (next.kind === "success") resetEmail();
    setState(next);
  };

  if (state.kind === "success") {
    return (
      <div className="border-border bg-card rounded-xl border p-6 text-center sm:p-8" role="status">
        <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-emerald-500/12">
          <CircleCheck
            aria-hidden="true"
            className="size-6 text-emerald-600 dark:text-emerald-400"
          />
        </div>
        <h3 className="mb-2 text-xl font-semibold">You are on the Pro early-access list</h3>
        <p className="text-muted-foreground mb-6 text-sm leading-relaxed">
          We recorded your workflow and pricing preference. We will reach out first when Pro /
          Flipper opens with founding member pricing.
        </p>
        <div className="flex flex-col gap-2.5 sm:flex-row sm:justify-end">
          <button
            type="button"
            className={cn(buttonVariants({ variant: "outline", size: "lg" }))}
            onClick={() => setState({ kind: "idle" })}
          >
            Submit Another Response
          </button>
          <a href="/search" className={cn(buttonVariants({ variant: "default", size: "lg" }))}>
            Search Live Inventory
          </a>
        </div>
      </div>
    );
  }

  return (
    <form
      method="post"
      action="/api/pro-waitlist"
      onSubmit={onSubmit}
      className="border-border bg-card rounded-xl border p-6 sm:p-8"
    >
      <input type="hidden" name="sourcePage" value={sourcePage} />
      <input type="hidden" name="role" value={role} />
      <input type="hidden" name="targetPrice" value={targetPrice} />
      <input type="hidden" name="topFeature" value={topFeature} />
      <div className="mb-6 flex items-center gap-3">
        <div className="bg-muted border-border flex size-10 shrink-0 items-center justify-center rounded-lg border">
          <Zap aria-hidden="true" className="text-foreground size-5" />
        </div>
        <div>
          <h2 className="text-lg font-semibold">Join Pro / Flipper Early Access</h2>
          <p className="text-muted-foreground text-sm">
            No card required. Help shape the first release and lock in founding pricing.
          </p>
        </div>
      </div>

      <fieldset disabled={state.kind === "pending"} className="flex min-w-0 flex-col gap-4">
        {state.kind === "error" && (
          <div
            role="alert"
            className="border-destructive/40 bg-destructive/10 text-destructive flex items-center gap-2 rounded-lg border p-3 text-sm"
          >
            <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
            {state.message}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="pro-email" className={labelClass}>
            Work or personal email
          </label>
          <input
            id="pro-email"
            name="email"
            type="email"
            required
            maxLength={320}
            placeholder="you@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className={controlClass + " h-9 py-1"}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <label htmlFor="pro-role" className={labelClass}>
              How do you pull parts?
            </label>
            <Select
              items={proRoleItems}
              value={role}
              onValueChange={(value) => {
                if (value !== null) setRole(value);
              }}
            >
              <SelectTrigger id="pro-role" className={selectTriggerClass}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectGroup>
                  {proRoleItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <label htmlFor="pro-price" className={labelClass}>
              Fair monthly price for Pro?
            </label>
            <Select
              items={proPriceItems}
              value={targetPrice}
              onValueChange={(value) => {
                if (value !== null) setTargetPrice(value);
              }}
            >
              <SelectTrigger id="pro-price" className={selectTriggerClass}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectGroup>
                  {proPriceItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="pro-feature" className={labelClass}>
            Which Pro capability would pay for itself first?
          </label>
          <Select
            items={proFeatureItems}
            value={topFeature}
            onValueChange={(value) => {
              if (value !== null) setTopFeature(value);
            }}
          >
            <SelectTrigger id="pro-feature" className={selectTriggerClass}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectGroup>
                {proFeatureItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="pro-focus" className={labelClass}>
            What donor vehicles or parts do you hunt most? (optional)
          </label>
          <input
            id="pro-focus"
            name="donorFocus"
            type="text"
            maxLength={300}
            placeholder="e.g. 2015+ BMW LED headlights, 4WD Tacoma drivetrains, manual swaps"
            className={controlClass + " h-9 py-1"}
          />
        </div>

        <div className="flex flex-col sm:flex-row sm:justify-end">
          <button
            type="submit"
            className={cn(buttonVariants({ variant: "default", size: "lg" }), "w-full sm:w-auto")}
          >
            {state.kind === "pending" ? (
              <>
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                Saving
              </>
            ) : (
              <>
                <Send aria-hidden="true" className="size-4" />
                Request Pro Early Access
              </>
            )}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

type PullerTab = "request" | "puller";

export function PartsPullerIntake({ initialTab = "request" }: { readonly initialTab?: PullerTab }) {
  const [tab, setTab] = useState<PullerTab>(initialTab);
  const [state, setState] = useState<SubmissionState>({ kind: "idle" });
  const [budgetRange, setBudgetRange] = useState("150_350");
  const [deliveryPreference, setDeliveryPreference] = useState("ship_to_me");
  const [canShip, setCanShip] = useState(true);
  const { email, setEmail, resetEmail } = useAccountEmail();

  const switchTab = (next: PullerTab) => {
    setTab(next);
    setState({ kind: "idle" });
  };

  const onSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (state.kind === "pending") return;
    const fields = new FormData(event.currentTarget);
    const kind: DemandKind = tab === "request" ? "part-pull-request" : "puller-signup";
    setState({ kind: "pending" });
    const next = await submitDemand(kind, fields);

    if (next.kind === "success") resetEmail();
    setState(next);
  };

  return (
    <div className="border-border bg-card rounded-xl border p-6 sm:p-8">
      <div
        role="tablist"
        aria-label="Parts Puller pilot options"
        className="bg-muted mb-6 grid grid-cols-2 gap-1 rounded-lg p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "request"}
          onClick={() => switchTab("request")}
          className={cn(
            "rounded-md px-3 py-2 text-sm font-medium transition-colors",
            tab === "request"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Request a Part Pull
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "puller"}
          onClick={() => switchTab("puller")}
          className={cn(
            "rounded-md px-3 py-2 text-sm font-medium transition-colors",
            tab === "puller"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Join as a Local Puller
        </button>
      </div>

      {state.kind === "success" ? (
        <div className="py-6 text-center" role="status">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-emerald-500/12">
            <CircleCheck
              aria-hidden="true"
              className="size-6 text-emerald-600 dark:text-emerald-400"
            />
          </div>
          <h3 className="mb-2 text-xl font-semibold">
            {tab === "request" ? "Part Pull Request Received" : "Puller Profile Saved"}
          </h3>
          <p className="text-muted-foreground mx-auto mb-6 max-w-md text-sm leading-relaxed">
            {tab === "request"
              ? "We will check matching live donor vehicles and email you if a verified local puller covers a yard with your vehicle."
              : "Thanks for signing up. We will notify you as buyer pull requests arrive for yards in your metro area."}
          </p>
          <button
            type="button"
            className={cn(buttonVariants({ variant: "outline", size: "lg" }))}
            onClick={() => setState({ kind: "idle" })}
          >
            {tab === "request" ? "Submit Another Part Request" : "Update or Add Another Metro"}
          </button>
        </div>
      ) : tab === "request" ? (
        <form method="post" action="/api/part-pull-request" onSubmit={onSubmit}>
          <input type="hidden" name="budgetRange" value={budgetRange} />
          <input type="hidden" name="deliveryPreference" value={deliveryPreference} />
          <fieldset disabled={state.kind === "pending"} className="flex min-w-0 flex-col gap-4">
            <div className="mb-2">
              <h2 className="text-lg font-semibold">Request a local parts pull</h2>
              <p className="text-muted-foreground text-sm">
                Tell us what part you need. We check our live yard index and match requests with
                local pullers in covered metros.
              </p>
            </div>

            {state.kind === "error" && (
              <div
                role="alert"
                className="border-destructive/40 bg-destructive/10 text-destructive flex items-center gap-2 rounded-lg border p-3 text-sm"
              >
                <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
                {state.message}
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="pull-name" className={labelClass}>
                  Your name
                </label>
                <input
                  id="pull-name"
                  name="requesterName"
                  type="text"
                  required
                  maxLength={100}
                  placeholder="Your name"
                  className={controlClass + " h-9 py-1"}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="pull-email" className={labelClass}>
                  Email
                </label>
                <input
                  id="pull-email"
                  name="requesterEmail"
                  type="email"
                  required
                  maxLength={320}
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className={controlClass + " h-9 py-1"}
                />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <label htmlFor="pull-vehicle" className={labelClass}>
                  Year, make, and model
                </label>
                <input
                  id="pull-vehicle"
                  name="vehicleSummary"
                  type="text"
                  required
                  minLength={3}
                  maxLength={200}
                  placeholder="e.g. 2016 Honda Civic EX or 2018 BMW 330i"
                  className={controlClass + " h-9 py-1"}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="pull-zip" className={labelClass}>
                  Your ZIP code
                </label>
                <input
                  id="pull-zip"
                  name="destinationZip"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]{5}"
                  required
                  maxLength={5}
                  placeholder="78701"
                  className={controlClass + " h-9 py-1"}
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="pull-part" className={labelClass}>
                Specific part needed
              </label>
              <input
                id="pull-part"
                name="partNeeded"
                type="text"
                required
                minLength={3}
                maxLength={500}
                placeholder="e.g. Driver side adaptive LED headlight, rear differential, or ECU"
                className={controlClass + " h-9 py-1"}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor="pull-budget" className={labelClass}>
                  Target budget (part + pull fee)
                </label>
                <Select
                  items={pullBudgetItems}
                  value={budgetRange}
                  onValueChange={(value) => {
                    if (value !== null) setBudgetRange(value);
                  }}
                >
                  <SelectTrigger id="pull-budget" className={selectTriggerClass}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    <SelectGroup>
                      {pullBudgetItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor="pull-delivery" className={labelClass}>
                  Delivery preference
                </label>
                <Select
                  items={pullDeliveryItems}
                  value={deliveryPreference}
                  onValueChange={(value) => {
                    if (value !== null) setDeliveryPreference(value);
                  }}
                >
                  <SelectTrigger id="pull-delivery" className={selectTriggerClass}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    <SelectGroup>
                      {pullDeliveryItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="pull-vin" className={labelClass}>
                Donor VIN from Junkyard Index (optional)
              </label>
              <input
                id="pull-vin"
                name="referenceVin"
                type="text"
                maxLength={17}
                placeholder="Optional 17-character VIN if you already spotted a donor"
                className={controlClass + " h-9 py-1 font-mono uppercase"}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="pull-notes" className={labelClass}>
                Trim, color, or condition notes (optional)
              </label>
              <textarea
                id="pull-notes"
                name="notes"
                rows={3}
                maxLength={1500}
                placeholder="Paint code, connector style, or deadline"
                className={controlClass + " py-2"}
              />
            </div>

            <div className="flex flex-col sm:flex-row sm:justify-end">
              <button
                type="submit"
                className={cn(
                  buttonVariants({ variant: "default", size: "lg" }),
                  "w-full sm:w-auto",
                )}
              >
                {state.kind === "pending" ? (
                  <>
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                    Submitting
                  </>
                ) : (
                  <>
                    <Send aria-hidden="true" className="size-4" />
                    Submit Part Pull Request
                  </>
                )}
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <form method="post" action="/api/puller-signup" onSubmit={onSubmit}>
          {canShip && <input type="hidden" name="canShip" value="on" />}
          <fieldset disabled={state.kind === "pending"} className="flex min-w-0 flex-col gap-4">
            <div className="mb-2 flex items-start gap-3">
              <div className="bg-muted border-border flex size-9 shrink-0 items-center justify-center rounded-lg border">
                <Wrench aria-hidden="true" className="text-foreground size-4" />
              </div>
              <div>
                <h2 className="text-lg font-semibold">Join the Local Puller Network</h2>
                <p className="text-muted-foreground text-sm">
                  Already pulling parts at local self-service yards? Get matched with buyers willing
                  to pay pull bounties.
                </p>
              </div>
            </div>

            {state.kind === "error" && (
              <div
                role="alert"
                className="border-destructive/40 bg-destructive/10 text-destructive flex items-center gap-2 rounded-lg border p-3 text-sm"
              >
                <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
                {state.message}
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="puller-name" className={labelClass}>
                  Your name
                </label>
                <input
                  id="puller-name"
                  name="name"
                  type="text"
                  required
                  maxLength={100}
                  placeholder="Your name"
                  className={controlClass + " h-9 py-1"}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="puller-email" className={labelClass}>
                  Email
                </label>
                <input
                  id="puller-email"
                  name="email"
                  type="email"
                  required
                  maxLength={320}
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className={controlClass + " h-9 py-1"}
                />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="puller-zip" className={labelClass}>
                  Home ZIP
                </label>
                <input
                  id="puller-zip"
                  name="homeZip"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]{5}"
                  required
                  maxLength={5}
                  placeholder="43215"
                  className={controlClass + " h-9 py-1"}
                />
              </div>
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <label htmlFor="puller-metro" className={labelClass}>
                  Metro area
                </label>
                <input
                  id="puller-metro"
                  name="metroArea"
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  placeholder="e.g. Dallas-Fort Worth, TX or Columbus, OH"
                  className={controlClass + " h-9 py-1"}
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="puller-yards" className={labelClass}>
                Salvage yards you visit regularly
              </label>
              <textarea
                id="puller-yards"
                name="frequentYards"
                rows={3}
                required
                minLength={2}
                maxLength={500}
                placeholder="e.g. Pick-n-Pull Dallas, LKQ Pick Your Part Fort Worth, Pull-A-Part"
                className={controlClass + " py-2"}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="puller-specialties" className={labelClass}>
                Brands or part specialties (optional)
              </label>
              <input
                id="puller-specialties"
                name="specialties"
                type="text"
                maxLength={500}
                placeholder="e.g. German electronics, trucks/4WD drivetrains, interior trim"
                className={controlClass + " h-9 py-1"}
              />
            </div>

            <label
              htmlFor="puller-can-ship"
              className="flex cursor-pointer items-center gap-2.5 text-sm select-none"
            >
              <Checkbox
                id="puller-can-ship"
                checked={canShip}
                onCheckedChange={(checked) => setCanShip(checked === true)}
              />
              <span>I can pack and ship pulled parts via USPS, UPS, or FedEx</span>
            </label>

            <div className="flex flex-col sm:flex-row sm:justify-end">
              <button
                type="submit"
                className={cn(
                  buttonVariants({ variant: "default", size: "lg" }),
                  "w-full sm:w-auto",
                )}
              >
                {state.kind === "pending" ? (
                  <>
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                    Saving
                  </>
                ) : (
                  <>
                    <Send aria-hidden="true" className="size-4" />
                    Apply as a Local Puller
                  </>
                )}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
