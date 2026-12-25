import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { Option, Schema } from "effect";

const FINISH_WITHIN_MS = 60 * 60 * 1000;

const Uuid = Schema.String.check(Schema.isUUID(4));

/** A form someone submitted on this device, waiting until they are signed in. */
export interface Submission<F> {
  readonly id: string;
  readonly savedAt: number;
  readonly form: F;
}

const stored = (read: () => Storage): Storage | null => {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
};

const device = () => stored(() => globalThis.localStorage);
const tab = () => stored(() => globalThis.sessionStorage);

/**
 * Keeps submitted forms of one kind while their author signs in, and gives each back once. `form`
 * lists the only actions that can ever be stored and sent later. `name` keeps the kinds apart.
 */
function make<F, I>(name: string, form: Schema.Codec<F, I>) {
  const prefix = `${name}:`;
  const leftFromTab = `${name}-left`;
  const unanswered = `${name}-unanswered`;

  const decodeHeld = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({ id: Uuid, savedAt: Schema.Finite, form })),
  );

  // Puts the fields in one order, so equal forms compare equal.
  const encodeForm = Schema.encodeSync(form);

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
      if (!key?.startsWith(prefix)) continue;
      const held = readKey(store, key);

      if (!held || now - held.savedAt > IntentDrafts.TTL_MS) store.removeItem(key);
    }
  }

  /** The id of the same form if it was sent before and no answer came back. */
  function unansweredId(form: F, now: number): string | null {
    const store = device();
    const sent = store && readKey(store, unanswered);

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
  function hold(form: F, now = Date.now()): Submission<F> {
    const id = unansweredId(form, now) ?? crypto.randomUUID();
    const submission: Submission<F> = { id, savedAt: now, form };

    try {
      const store = device();

      if (!store) throw new Error("Storage is not available");

      dropStale(store, now);
      store.setItem(prefix + submission.id, JSON.stringify(submission));
    } catch {
      unsaved.add(submission.id);
    }

    return submission;
  }

  const forgetTab = () => {
    try {
      tab()?.removeItem(leftFromTab);
    } catch {
      // The tab mark only ever allows finishing, so failing to clear it is covered by taking once.
    }
  };

  /** The person is about to sign in on another page. Only this tab may finish the form afterwards. */
  function leave({ id }: Submission<F>) {
    try {
      tab()?.setItem(leftFromTab, id);
    } catch {
      // Without the mark the form is not sent, and its draft still refills it.
    }
  }

  function discard({ id }: Submission<F>) {
    unsaved.delete(id);
    forgetTab();

    try {
      device()?.removeItem(prefix + id);
    } catch {
      // Unreadable storage cannot give the form back either.
    }
  }

  // Other tabs wait here, so two of them cannot both find the same form.
  const alone = <A>(work: () => A): Promise<A> =>
    "locks" in navigator
      ? navigator.locks.request(prefix, () => work())
      : Promise.resolve().then(work);

  /** Removes the form before it is sent. False means another tab or an earlier click already took it. */
  async function take({ id }: Submission<F>): Promise<boolean> {
    forgetTab();

    if (unsaved.delete(id)) return true;

    return alone(() => {
      const store = device();
      const key = prefix + id;

      if (!store || readKey(store, key) === null) return false;

      store.removeItem(key);

      return true;
    });
  }

  function sending(submission: Submission<F>) {
    try {
      device()?.setItem(unanswered, JSON.stringify(submission));
    } catch {
      // Without storage a lost answer looks like a new form.
    }
  }

  function answered() {
    try {
      device()?.removeItem(unanswered);
    } catch {
      // It expires by itself.
    }
  }

  /** The form this tab left to sign in for, removed so it is used once. After an hour it is only a draft. */
  async function takeReturning(
    now = Date.now(),
  ): Promise<{ readonly submission: Submission<F>; readonly expired: boolean } | null> {
    const id = tab()?.getItem(leftFromTab);
    const store = device();

    if (!id || !store) return null;

    const submission = readKey(store, prefix + id);

    if (!submission || !(await take(submission))) {
      forgetTab();

      return null;
    }

    const age = now - submission.savedAt;

    if (age < 0 || age > IntentDrafts.TTL_MS) return null;

    return { submission, expired: age > FINISH_WITHIN_MS };
  }

  return { hold, leave, discard, take, takeReturning, sending, answered } as const;
}

export const Submission = { make } as const;
