import { Schema } from "effect";

export const pypAliases = [
  "www.pyp.com",
  "pyp.com",
  "www.lkqpickyourpart.com",
  "lkqpickyourpart.com",
] as const;

export const pypHostScope = "host:pyp.com";
export const pypYardScope = (yard: string) => "yard:pyp:" + yard;
export const isPypAlias = (host: string) => pypAliases.some((alias) => alias === host);

const yard = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));
const deployment = Schema.String.check(Schema.isPattern(/^dpl_[a-zA-Z0-9]{1,100}$/u));

export const PypAdmission = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  day,
  runId: Schema.String.check(Schema.isUUID(4)),
  workflowRunId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  deploymentId: deployment,
  yard: Schema.NullOr(yard),
  url: Schema.URLFromString,
});

export type PypAdmission = typeof PypAdmission.Type;

export const validPypTarget = ({ url, yard }: PypAdmission) => {
  if (url.protocol !== "https:" || !isPypAlias(url.host)) return false;
  const base = url.origin;

  if (yard === null) return url.href === base + "/inventory/";

  const page = url.searchParams.get("page");

  if (page === null || !/^(?:0|[1-9]\d{0,5})$/u.test(page)) return false;
  const query = new URLSearchParams({ store: yard, filter: "", page, pageSize: "500" });

  return url.href === base + "/DesktopModules/pyp_api/api/Inventory/Filter?" + query;
};

const policy = Schema.Struct({
  dailyLimit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
  pacingMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
  blockMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
});

export const PypBooking = Schema.Struct({
  day,
  deploymentId: deployment,
  writerFrom: Schema.Int,
  writerUntil: Schema.Int,
  host: policy,
  stores: Schema.Array(Schema.Struct({ yard, policy })).check(Schema.isMinLength(1)),
});

export type PypBooking = typeof PypBooking.Type;
