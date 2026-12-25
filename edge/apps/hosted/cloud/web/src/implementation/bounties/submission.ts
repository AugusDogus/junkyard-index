import type { BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import {
  BountyDraftData,
  IntentDrafts,
  PullerProfileDraftData,
} from "@junkyard-index/marketing/intent-drafts";
import { Option, Schema } from "effect";

const PREFIX = "jyi:submission:";
const LEFT_FROM_TAB = "jyi:submission-left";
const UNANSWERED = "jyi:submission-unanswered";
const FINISH_WITHIN_MS = 60 * 60 * 1000;

const Uuid = Schema.String.check(Schema.isUUID(4));

// The only actions that may finish by themselves after signing in. Offers, payments, accepting,
// cancelling and confirming are not here, so none of those can ever be stored and sent later.
const Form = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("post"), values: BountyDraftData }),
  Schema.Struct({ kind: Schema.Literal("profile"), values: PullerProfileDraftData }),
]);

type Form = typeof Form.Type;

const Held = Schema.Struct({ id: Uuid, savedAt: Schema.Finite, form: Form });

/** A form someone submitted on this device, waiting until they are signed in. */
export type Submission = typeof Held.Type;

const decodeHeld = Schema.decodeUnknownOption(Schema.fromJsonString(Held));
// Puts the fields in one order, so equal forms compare equal.

const encodeForm = Schema.encodeSync(Form);

const stored = (read: () => Storage): Storage | null => {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
};

const device = () => stored(() => globalThis.localStorage);
const tab = () => stored(() => globalThis.sessionStorage);

// Submissions made on this page that storage could not keep. They can still finish without leaving.
const unsaved = new Set<string>();

const readKey = (store: Storage, key: string) => {
  try {
    return Option.getOrNull(decodeHeld(store.getItem(key)));
  } catch {
    return null;
  }
};

function dropStale(store: Storage, now: number) {
  const keys = Array.from({ length: store.length }, (_, index) => store.key(index));

  for (const key of keys) {
    if (!key?.startsWith(PREFIX)) continue;
    const held = readKey(store, key);

    if (!held || now - held.savedAt > IntentDrafts.TTL_MS) store.removeItem(key);
  }
}

/** The id of the same form if it was sent before and no answer came back. */
function unansweredId(form: Form, now: number): string | null {
  const store = device();
  const sent = store && readKey(store, UNANSWERED);

  return sent &&
    now - sent.savedAt <= FINISH_WITHIN_MS &&
    JSON.stringify(sent.form) === JSON.stringify(encodeForm(form))
    ? sent.id
    : null;
}

/**
 * Keeps a submitted form while its author signs in. A form that got no answer keeps its id when it is
 * submitted again unchanged, so the server can tell that it already has it.
 */
function hold(form: Form, now = Date.now()): Submission {
  const id = unansweredId(form, now) ?? crypto.randomUUID();
  const submission: Submission = { id, savedAt: now, form };

  try {
    const store = device();

    if (!store) throw new Error("Storage is not available");

    dropStale(store, now);
    store.setItem(PREFIX + submission.id, JSON.stringify(submission));
  } catch {
    unsaved.add(submission.id);
  }

  return submission;
}

const forgetTab = () => {
  try {
    tab()?.removeItem(LEFT_FROM_TAB);
  } catch {
    // The tab mark only ever allows finishing, so failing to clear it is covered by taking once.
  }
};

/** The person is about to sign in on another page. Only this tab may finish the form afterwards. */
function leave({ id }: Submission) {
  try {
    tab()?.setItem(LEFT_FROM_TAB, id);
  } catch {
    // Without the mark the form is not sent, and its draft still refills it.
  }
}

function discard({ id }: Submission) {
  unsaved.delete(id);
  forgetTab();

  try {
    device()?.removeItem(PREFIX + id);
  } catch {
    // Unreadable storage cannot give the form back either.
  }
}

// Other tabs wait here, so two of them cannot both find the same form.
const alone = <A>(work: () => A): Promise<A> =>
  "locks" in navigator
    ? navigator.locks.request(PREFIX, () => work())
    : Promise.resolve().then(work);

/** Removes the form before it is sent. False means another tab or an earlier click already took it. */
async function take({ id }: Submission): Promise<boolean> {
  forgetTab();

  if (unsaved.delete(id)) return true;

  return alone(() => {
    const store = device();
    const key = PREFIX + id;

    if (!store || readKey(store, key) === null) return false;

    store.removeItem(key);

    return true;
  });
}

function sending(submission: Submission) {
  try {
    device()?.setItem(UNANSWERED, JSON.stringify(submission));
  } catch {
    // Without storage a lost answer looks like a new form.
  }
}

function answered() {
  try {
    device()?.removeItem(UNANSWERED);
  } catch {
    // It expires by itself.
  }
}

/** The form this tab left to sign in for, removed so it is used once. After an hour it is only a draft. */
async function takeReturning(
  now = Date.now(),
): Promise<{ readonly submission: Submission; readonly expired: boolean } | null> {
  const id = stored(() => globalThis.sessionStorage)?.getItem(LEFT_FROM_TAB);
  const store = device();

  if (!id || !store) return null;

  const submission = readKey(store, PREFIX + id);

  if (!submission || !(await take(submission))) {
    forgetTab();

    return null;
  }

  const age = now - submission.savedAt;

  if (age < 0 || age > IntentDrafts.TTL_MS) return null;

  return { submission, expired: age > FINISH_WITHIN_MS };
}

export function parseDollarsToCents(raw: string): number {
  const num = Number(raw);

  if (!Number.isFinite(num) || num < 0) return 0;

  return Math.round(num * 100);
}

const optional = (text: string) => text.trim() || undefined;

function command({ id, form }: Submission): BountyCommand {
  switch (form.kind) {
    case "post":
      return {
        action: "create_bounty",
        requestId: id,
        partName: form.values.partName,
        partNumber: optional(form.values.partNumber),
        yearMin: Number(form.values.yearMin),
        yearMax: Number(form.values.yearMax),
        make: form.values.make,
        model: form.values.model,
        trim: optional(form.values.trim),
        referenceVin: optional(form.values.referenceVin),
        preferredYard: optional(form.values.preferredYard),
        notes: optional(form.values.notes),
        destinationZip: form.values.destinationZip,
        deliveryPreference: form.values.deliveryPreference,
        bountyCents: parseDollarsToCents(form.values.bountyDollars),
        shippingCents: parseDollarsToCents(form.values.shippingDollars),
      };
    case "profile":
      return {
        action: "save_puller_profile",
        displayName: form.values.displayName,
        homeZip: form.values.homeZip,
        metroArea: form.values.metroArea,
        frequentYards: form.values.frequentYards,
        canShip: form.values.canShip,
        emailAlertsEnabled: form.values.emailAlertsEnabled,
        specialties: optional(form.values.specialties),
      };
  }
}

export const Submission = {
  hold,
  leave,
  discard,
  take,
  takeReturning,
  sending,
  answered,
  command,
} as const;
