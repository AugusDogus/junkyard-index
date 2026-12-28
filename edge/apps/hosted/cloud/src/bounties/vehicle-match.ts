import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { ConsumerModel } from "@junkyard-index/inventory/consumer-model";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { Effect } from "effect";
import type { SqlClient, Statement } from "effect/sql";

export interface BountyVehicleTarget {
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
}

export interface YardVehicleLike {
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly sourceModel?: string | null | undefined;
  readonly trim?: string | null | undefined;
}

interface CompiledBountyVehicleQuery {
  readonly makeCandidates: readonly string[];
  readonly patterns: readonly string[];
  readonly compactPatterns: readonly string[];
  readonly regexPatterns: readonly string[];
  readonly tokenGroups: readonly (readonly string[])[];
  readonly tsQueryBranches: readonly string[];
}

const TRAILING_CAB_OR_BED =
  /\s+(?:double\s+cab|crew\s+cab|extended\s+cab|ext\.?\s+cab|regular\s+cab|reg\.?\s+cab|quad\s+cab|king\s+cab|access\s+cab|super\s*cab|super\s*crew|crew\s*max|long\s+bed|short\s+bed)$/iu;

function normalizeWords(raw: string): string {
  return raw.trim().toLocaleLowerCase("en-US").replace(/\s+/gu, " ");
}

function compactText(raw: string): string {
  return raw
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/gu, "");
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/gu, "\\$&");
}

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Resolves the canonical make and raw lowercase make using inventory's shared alias rules
 * (`VehicleName` + `normalizeCanonicalMake`).
 */
export function bountyMakeCandidates(rawMake: string): readonly string[] {
  const raw = normalizeWords(rawMake);

  if (!raw) return [];

  const canonical = normalizeWords(normalizeCanonicalMake(rawMake));
  const out = new Set<string>([raw]);

  if (canonical && canonical !== "other") out.add(canonical);

  return [...out];
}

function stripBuyerSuffixes(model: string): string {
  let cleaned = normalizeWords(model);

  while (TRAILING_CAB_OR_BED.test(cleaned)) {
    const next = cleaned.replace(TRAILING_CAB_OR_BED, "").trim();

    if (!next) break;
    cleaned = next;
  }

  // If the buyer typed a badge code followed by trim words ("C230 Sport", "328i xDrive"),
  // keep the badge code so it matches the underlying class/series and badge rows.
  const words = cleaned.split(" ").filter(Boolean);
  const first = words[0] ?? "";

  if (words.length > 1 && /^(?:[a-z]{1,3}\d{2,4}[a-z]?|\d{3}[a-z]{1,2})$/u.test(first)) {
    return first;
  }

  // Rated full-size truck families ("Silverado 1500", "Sierra 1500") often appear in yards
  // without the rating or run-together ("SILVERADO", "SIERRA350").
  if (
    words.length === 2 &&
    first.length >= 5 &&
    /^[a-z]+$/u.test(first) &&
    /^(?:1500|2500|3500|4500)(?:hd)?$/u.test(words[1] ?? "")
  ) {
    return first;
  }

  return cleaned;
}

/**
 * Builds a PostgreSQL `simple` tsquery expression for a phrase so `search.vehicle.words`
 * GIN index narrows candidates before inspecting JSONB `card` fields.
 */
function phraseToTsQuery(phrase: string): string | null {
  const tokens = phrase.match(/[a-z0-9]+/gu);

  if (!tokens || tokens.length === 0) return null;

  const parts = tokens.map((part, index) => {
    const isLast = index === tokens.length - 1;
    const prefixable = isLast && part.length >= 2;
    const term = prefixable ? `${part}:*` : part;

    // Postgres's `simple` parser tokenizes hyphenated numbers ("F-150") as "-150".
    return index > 0 && /^\d+$/u.test(part) ? `(${term} | -${term})` : term;
  });

  return parts.length === 1 ? (parts[0] ?? null) : `(${parts.join(" & ")})`;
}

function addPhrase(
  phrase: string,
  patterns: Set<string>,
  compactPatterns: Set<string>,
  regexPatterns: Set<string>,
  tokenGroups: (readonly string[])[],
  tsQueryBranches: Set<string>,
) {
  const normalized = normalizeWords(phrase);

  if (!normalized) return;

  const compact = compactText(normalized);
  const words = normalized.match(/[a-z0-9]+/gu) ?? [];

  if (words.length > 0) tokenGroups.push(words);

  if (normalized.includes("-")) tokenGroups.push([normalized]);

  const ts = phraseToTsQuery(normalized);

  if (ts) tsQueryBranches.add(ts);

  if (normalized.length <= 2) {
    regexPatterns.add(`(?:^|[^a-z0-9])${escapeRegex(normalized)}(?:$|[^a-z0-9])`);

    return;
  }

  patterns.add(normalized);

  if (compact.length >= 3) compactPatterns.add(compact);
}

/**
 * Compiles a buyer's free-text make/model into make aliases, model substring patterns,
 * hyphen-folded compact patterns, anchored badge regexes, `search_tokens` match groups,
 * and GIN-indexable `words` tsquery branches.
 */
function compileBountyVehicleQuery(rawMake: string, rawModel: string): CompiledBountyVehicleQuery {
  const makeCandidates = bountyMakeCandidates(rawMake);
  const canonicalMake = normalizeCanonicalMake(rawMake);
  const makeKey = VehicleName.makeKey(rawMake) ?? VehicleName.makeKey(canonicalMake);

  const consumerResolved = ConsumerModel.resolve({ make: canonicalMake, model: rawModel });
  const baseFromRaw = VehicleName.baseModelName(canonicalMake, rawModel);
  const baseFromConsumer = VehicleName.baseModelName(canonicalMake, consumerResolved);

  const primary = stripBuyerSuffixes(baseFromConsumer);
  const secondary = stripBuyerSuffixes(baseFromRaw);

  const patterns = new Set<string>();
  const compactPatterns = new Set<string>();
  const regexPatterns = new Set<string>();
  const tokenGroups: (readonly string[])[] = [];
  const tsQueryBranches = new Set<string>();

  const roots = [...new Set([primary, secondary].filter(Boolean))];

  for (const root of roots) {
    addPhrase(root, patterns, compactPatterns, regexPatterns, tokenGroups, tsQueryBranches);

    const compact = compactText(root);

    // Badge codes like "C230", "E350", "K1500" often appear split ("C" + "230", "C/K 1500"),
    // or under Mercedes-Benz "<class>-Class" models in vPIC-normalized inventory.
    const badge = /^([a-z]{1,3})(\d{2,4}[a-z]?)$/u.exec(compact);

    if (badge) {
      const prefix = badge[1] ?? "";
      const digits = badge[2] ?? "";

      if (prefix && digits) tokenGroups.push([prefix, digits]);

      if (makeKey === "MERCEDESBENZ" && prefix && /^\d{3}$/u.test(digits)) {
        addPhrase(
          `${prefix}-class`,
          patterns,
          compactPatterns,
          regexPatterns,
          tokenGroups,
          tsQueryBranches,
        );

        // vPIC stores ML320/ML350/ML500 under "M-Class" while many yards list "ML-Class".
        if (prefix === "ml") {
          addPhrase(
            "m-class",
            patterns,
            compactPatterns,
            regexPatterns,
            tokenGroups,
            tsQueryBranches,
          );
        }
      }
    }

    // Reverse Mercedes class lookup ("C-Class" -> "C230"/"C300", "M-Class" -> "ML350").
    if (makeKey === "MERCEDESBENZ") {
      const mbClass = /^([a-z]{1,3})[\s-]*class$/u.exec(root);

      if (mbClass?.[1]) {
        const cls = mbClass[1];
        const prefixPattern = cls === "m" ? "ml?" : escapeRegex(cls);
        regexPatterns.add(`(?:^|[^a-z0-9])${prefixPattern}[0-9]{2,3}[a-z]?(?:$|[^a-z0-9])`);
        tsQueryBranches.add(`${cls}:*`);

        if (cls === "m") tsQueryBranches.add("ml:*");
      }
    }

    // BMW numeric badges ("328i", "330i", "535i") <-> "3 Series" / "5 Series".
    if (makeKey === "BMW") {
      const bmwBadge = /^([1-8])\d{2}[a-z]{0,2}$/u.exec(compact);

      if (bmwBadge?.[1]) {
        addPhrase(
          `${bmwBadge[1]} series`,
          patterns,
          compactPatterns,
          regexPatterns,
          tokenGroups,
          tsQueryBranches,
        );
      }

      const bmwSeries = /^([1-8])\s*series$/u.exec(root);

      if (bmwSeries?.[1]) {
        regexPatterns.add(`(?:^|[^a-z0-9])${bmwSeries[1]}[0-9]{2}[a-z]{0,2}(?:$|[^a-z0-9])`);
        tsQueryBranches.add(`${bmwSeries[1]}:*`);
      }
    }
  }

  return {
    makeCandidates,
    patterns: [...patterns],
    compactPatterns: [...compactPatterns],
    regexPatterns: [...regexPatterns],
    tokenGroups,
    tsQueryBranches: [...tsQueryBranches],
  };
}

function ginPreFilter(
  sql: SqlClient.SqlClient,
  compiled: CompiledBountyVehicleQuery,
): Statement.Fragment | null {
  const branches: Statement.Fragment[] = [];

  if (compiled.tsQueryBranches.length > 0) {
    const combined = compiled.tsQueryBranches.join(" | ");
    branches.push(sql`words @@ to_tsquery('simple', ${combined})`);
  }

  for (const group of compiled.tokenGroups) {
    if (group.length === 0) continue;

    branches.push(
      sql`search_tokens @> ARRAY[${sql.join(",", false)(group.map((t) => sql`${t}`))}]::text[]`,
    );
  }

  return branches.length > 0 ? sql`(${sql.or(branches)})` : null;
}

/** Shared SQL predicate for `search.vehicle` across store, nearby, and puller-alerts. */
export function bountyVehicleWhere(
  sql: SqlClient.SqlClient,
  target: BountyVehicleTarget,
  options?: { readonly useIndex?: boolean },
): Statement.Fragment {
  const compiled = compileBountyVehicleQuery(target.make, target.model);

  const makeClause =
    compiled.makeCandidates.length > 0
      ? sql`make_aliases && ARRAY[${sql.join(",", false)(compiled.makeCandidates.map((m) => sql`${m}`))}]::text[]`
      : sql`false`;

  const modelBranches: Statement.Fragment[] = [];

  for (const pattern of compiled.patterns) {
    const like = `%${escapeLike(pattern)}%`;
    modelBranches.push(sql`lower(coalesce(card->>'model', '')) LIKE ${like} ESCAPE '\\'`);
    modelBranches.push(sql`lower(coalesce(card->>'sourceModel', '')) LIKE ${like} ESCAPE '\\'`);
    modelBranches.push(sql`lower(coalesce(card->>'trim', '')) LIKE ${like} ESCAPE '\\'`);
  }

  for (const compact of compiled.compactPatterns) {
    const like = `%${escapeLike(compact)}%`;
    modelBranches.push(
      sql`regexp_replace(lower(coalesce(card->>'model', '')), '[^a-z0-9]+', '', 'g') LIKE ${like} ESCAPE '\\'`,
    );
    modelBranches.push(
      sql`regexp_replace(lower(coalesce(card->>'sourceModel', '')), '[^a-z0-9]+', '', 'g') LIKE ${like} ESCAPE '\\'`,
    );
  }

  for (const regex of compiled.regexPatterns) {
    modelBranches.push(sql`coalesce(card->>'model', '') ~* ${regex}`);
    modelBranches.push(sql`coalesce(card->>'sourceModel', '') ~* ${regex}`);
    modelBranches.push(sql`coalesce(card->>'trim', '') ~* ${regex}`);
  }

  for (const group of compiled.tokenGroups) {
    if (group.length === 0) continue;

    modelBranches.push(
      sql`search_tokens @> ARRAY[${sql.join(",", false)(group.map((t) => sql`${t}`))}]::text[]`,
    );
  }

  const modelClause = modelBranches.length > 0 ? sql`(${sql.or(modelBranches)})` : sql`true`;
  const indexClause = options?.useIndex ? ginPreFilter(sql, compiled) : null;

  return sql`year BETWEEN ${target.yearMin} AND ${target.yearMax}
    AND ${makeClause}
    ${indexClause ? sql`AND ${indexClause}` : sql``}
    AND ${modelClause}
    AND (card->>'isMissing')::boolean IS NOT TRUE`;
}

/**
 * Runs a `search.vehicle` query through the GIN `words`/`search_tokens` indexes first so
 * Postgres avoids scanning thousands of JSONB rows per make, falling back to the full scan
 * only when the indexed pass returns no rows (e.g. mid-word "Runner" -> "4Runner" or "CRV" -> "CR-V").
 */
export function queryWithVehicleIndex<A, E, R>(
  sql: SqlClient.SqlClient,
  target: BountyVehicleTarget,
  read: (where: Statement.Fragment) => Effect.Effect<readonly A[], E, R>,
): Effect.Effect<readonly A[], E, R> {
  return Effect.gen(function* () {
    const narrowed = yield* read(bountyVehicleWhere(sql, target, { useIndex: true }));

    if (narrowed.length > 0) return narrowed;

    return yield* read(bountyVehicleWhere(sql, target, { useIndex: false }));
  });
}

function makesMatch(bountyMake: string, vehicleMake: string): boolean {
  const bountyKey = VehicleName.makeKey(bountyMake);
  const vehicleKey = VehicleName.makeKey(vehicleMake);

  if (bountyKey && vehicleKey) return bountyKey === vehicleKey;

  return normalizeWords(bountyMake) === normalizeWords(vehicleMake);
}

/** Shared in-memory vehicle matcher for `yard-match.ts` using the exact same rules. */
export function bountyMatchesVehicle(
  target: BountyVehicleTarget,
  vehicle: YardVehicleLike,
): boolean {
  if (vehicle.year < target.yearMin || vehicle.year > target.yearMax) return false;

  if (!makesMatch(target.make, vehicle.make)) return false;

  const compiled = compileBountyVehicleQuery(target.make, target.model);

  if (
    compiled.patterns.length === 0 &&
    compiled.compactPatterns.length === 0 &&
    compiled.regexPatterns.length === 0 &&
    compiled.tokenGroups.length === 0
  ) {
    return true;
  }

  const fields = [vehicle.model, vehicle.sourceModel ?? "", vehicle.trim ?? ""].map(normalizeWords);

  const compactFields = [vehicle.model, vehicle.sourceModel ?? "", vehicle.trim ?? ""].map(
    compactText,
  );

  const vehicleTokens = new Set<string>(
    fields.flatMap((field) => [...(field ? [field] : []), ...(field.match(/[a-z0-9]+/gu) ?? [])]),
  );

  for (const pattern of compiled.patterns) {
    if (fields.some((field) => field.includes(pattern))) return true;
  }

  for (const compact of compiled.compactPatterns) {
    if (compactFields.some((field) => field.includes(compact))) return true;
  }

  for (const regex of compiled.regexPatterns) {
    const matcher = new RegExp(regex, "iu");

    if (fields.some((field) => matcher.test(field))) return true;
  }

  for (const group of compiled.tokenGroups) {
    if (group.length > 0 && group.every((token) => vehicleTokens.has(token))) return true;
  }

  return false;
}
