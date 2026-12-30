/**
 * Finds phone numbers, emails and contact links in what people write on a public bounty.
 *
 * Messages about parts are full of numbers, so a wrong match costs more than a missed one. Digits count as
 * a phone number only when they are written like one or follow words such as "call me". Links count only
 * when they lead to a person's profile, chat or payment page, so a parts diagram can still be linked.
 */
export type ContactKind = "phone" | "email" | "link" | "handle";

export interface ContactMatch {
  readonly kind: ContactKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const EMAIL =
  /(?<![\w.+-])(?=[\w.+-]*[a-z_][\w.+-]*@)[a-z0-9][\w.+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?![\w-])|\b[a-z0-9][\w.+-]*\s+at\s+(?:gmail|yahoo|hotmail|outlook|icloud|aol|proton(?:mail)?)(?:\.com|\.me)\b/giu;

/** Profile, chat and payment pages. Each needs a path: the bare site name is only a mention. */
const LINK =
  /(?<![\w@.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:facebook\.com|fb\.com|fb\.me|m\.me|instagram\.com|instagr\.am|t\.me|telegram\.me|wa\.me|whatsapp\.com|snapchat\.com|tiktok\.com|twitter\.com|x\.com|threads\.net|discord\.gg|discord\.com|linktr\.ee|venmo\.com|cash\.app|paypal\.me|signal\.me)\/[^\s<>"')\]]*[^\s<>"')\].,!?;:]|\b(?:mailto|tel|sms):[^\s<>"')\]]+/giu;

const APP =
  "(?:ig|insta(?:gram)?|fb|facebook|messenger|snap(?:chat)?|telegram|tg|whats\\s?app|discord|venmo|cash\\s?app|zelle|tik\\s?tok|twitter|kik)";

const HANDLE_PATTERNS = [
  // "ig @name", "dm me @name", but not "3 pm @pullapart"
  new RegExp(
    `(?<!\\d\\s?)\\b(?:${APP}|dm|pm|message|msg|follow|add)(?:\\s+(?:me|us|is|on|at))*\\s*[:=-]?\\s*(?<found>[@$][a-z_][\\w.-]{1,30}\\w)`,
    "giu",
  ),
  // "my insta is name"
  new RegExp(`\\bmy\\s+${APP}\\s*(?:is|:|=)\\s*(?<found>[@$]?[a-z_][\\w.#]{2,30})`, "giu"),
  // "insta: name_99". Without a digit, dot or underscore it may be any word.
  new RegExp(
    `\\b${APP}\\s*[:=]\\s*(?<found>(?=[\\w.#]*(?:\\d|_|[a-z]\\.[a-z]))[a-z_][\\w.#]{2,30})`,
    "giu",
  ),
  // "@name_99" by itself. "@pullapart" and "@row14" are how people write "at the yard".
  /(?<![\w.@])(?<found>@(?!(?:row|aisle|space|yard|i|us|hwy|rt)\d)(?=[\w.]*[\d_])[a-z_][\w.]{2,30})/giu,
];

/** US area codes and exchanges never start with 0 or 1, which already rules out many part numbers. */
const SPACED_PHONE =
  /(?<![\w$.\-/#])(?:\+?1[\s.-]?)?(?:\([2-9]\d{2}\)\s*[2-9]\d{2}[\s.-]?\d{4}|[2-9]\d{2}(?<gap>[-.–\s])\s?[2-9]\d{2}[-.–\s]\s?\d{4})(?![\w/]|[-.]\d)/gu;

const INTERNATIONAL_PHONE = /(?<![\w+])\+(?:[\s.-]?\(?\d\)?){10,15}(?![\w-])/gu;

/** Any ten digits. These are a phone number only beside words that say so. */
const BARE_PHONE =
  /(?<![\w$.\-/])(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]?[2-9]\d{2}[\s.-]?\d{4}(?![\w/]|[-.]\d)/gu;

const ASKS_BEFORE =
  /\b(?:call(?:\s+or\s+text)?|text(?:\s+or\s+call)?|txt|sms|whats\s?app|zelle|(?:ring|reach|contact)\s+(?:me|us)|ll[aá]ma(?:me)?|h[aá]bla(?:me)?|n[uú]mero(?:\s+es)?|cel|(?:my|cell|phone|mobile)\s*(?:cell|phone|mobile)?\s*(?:number|num|no\.?|#|:)|my\s+(?:cell|phone|mobile)|phone|cell\s?phone|ph|tel)(?:\s*(?:me|us|at|on|is|or|and|@|:|=|-|#|text|call|my|cell|phone|number))*[\s:=(-]*$/iu;

const ASKS_AFTER =
  /^\s*[,;.(-]?\s*(?:(?:call|text|txt)\s+(?:me|us|or|any\s?time)|(?:my\s+)?cell\b)/iu;

const NAMES_A_PART =
  /(?:\bpart\s*(?:number|num|no\.?|#)?|\bp\/?n|\boem|\bstock\s*(?:number|no\.?|#)?|\bstk|\bsku|\bcasting|\bvin|\binterchange|\bhollander|\bnumber\s+on\s+(?:it|the\s+\w+))\s*(?:is|#|:|=|-)*\s*$/iu;

/** A list that starts with a part number, as in "p/n 204-820-5659, also 204-820-5661". */
const LISTS_PARTS = /(?:\bp\/?n\b|\boem\b|\bpart\s*(?:numbers?|nos?\.?|#))[^.!?\n]*$/iu;

/** Four digits that are probably a model year or a round number, as in "fits 325 330 2006". */
const looksLikeYear = (text: string) => /(?:19[5-9]\d|20[0-3]\d|\d00)$/u.test(text);

const JUST_BEFORE = 48;

interface Reading {
  /** The field asks for a part number, so digits alone are one. */
  readonly partNumber?: boolean;
}

function phones(text: string, partNumber: boolean): readonly ContactMatch[] {
  const found: ContactMatch[] = [];

  const add = (match: RegExpExecArray, written: boolean) => {
    const start = match.index;
    const end = start + match[0].length;
    const before = text.slice(Math.max(0, start - JUST_BEFORE), start);

    if (NAMES_A_PART.test(before)) return;

    const asked = ASKS_BEFORE.test(before) || ASKS_AFTER.test(text.slice(end));
    const isPart = partNumber || LISTS_PARTS.test(text.slice(0, start));

    const plain =
      !isPart && written && !(/\s/u.test(match.groups?.gap ?? "") && looksLikeYear(match[0]));

    if (asked || plain) found.push({ kind: "phone", start, end, text: match[0] });
  };

  for (const match of text.matchAll(SPACED_PHONE)) add(match, true);

  for (const match of text.matchAll(INTERNATIONAL_PHONE)) add(match, true);

  for (const match of text.matchAll(BARE_PHONE)) add(match, false);

  return found;
}

function matchesOf(kind: ContactKind, pattern: RegExp, text: string): readonly ContactMatch[] {
  return [...text.matchAll(pattern)].map((match) => {
    const found = match.groups?.found ?? match[0];
    const start = match.index + match[0].length - found.length;

    return { kind, start, end: start + found.length, text: found };
  });
}

/** In the order they appear, without overlaps. */
export function findContactDetails(
  text: string,
  { partNumber = false }: Reading = {},
): readonly ContactMatch[] {
  const all = [
    ...matchesOf("email", EMAIL, text),
    ...matchesOf("link", LINK, text),
    ...HANDLE_PATTERNS.flatMap((pattern) => matchesOf("handle", pattern, text)),
    ...phones(text, partNumber),
  ].toSorted((a, b) => a.start - b.start || b.end - a.end);

  const kept: ContactMatch[] = [];

  for (const match of all) if (match.start >= (kept.at(-1)?.end ?? 0)) kept.push(match);

  return kept;
}

/** Takes out only the contact details, and the gap they leave. */
export function removeContactDetails(text: string, reading: Reading = {}): string {
  let kept = "";
  let from = 0;

  for (const { start, end } of findContactDetails(text, reading)) {
    const before = text.slice(from, start);
    const joinsSpaces = /(?:^|\s)$/u.test(kept + before) && /^\s/u.test(text.slice(end));
    kept += before;
    from = joinsSpaces ? end + 1 : end;
  }

  return (kept + text.slice(from)).replace(/\(\s*\)/gu, "").trim();
}

const KIND_NAMES: Readonly<Record<ContactKind, string>> = {
  phone: "a phone number",
  email: "an email address",
  link: "a contact link",
  handle: "a username",
};

export const contactKindName = (kind: ContactKind) => KIND_NAMES[kind];

export const hasContactDetails = (text: string, reading: Reading = {}) =>
  findContactDetails(text, reading).length > 0;
