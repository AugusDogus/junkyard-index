import { Predicate } from "effect";
import { type CleanedWhere, createAdapterFactory, type CustomAdapter } from "better-auth/adapters";

/** Runs one statement and returns its rows. */
export type RunAuthQuery = <T>(
  text: string,
  values: readonly unknown[],
) => Promise<readonly (T & object)[]>;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const table = (model: string) => `"auth".${quoted(model)}`;

const comparisons = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

/** One statement's parts. They share a list of values, so no value is ever part of the text. */
function statement(columnOf: (field: string) => string, model: string) {
  const values: unknown[] = [];
  const bind = <T>(value: T) => `$${values.push(value)}`;
  const id = `${table(model)}.${quoted(columnOf("id"))}`;

  const condition = ({ field, operator = "eq", value, mode }: CleanedWhere) => {
    const column = `${table(model)}.${quoted(columnOf(field))}`;
    const list = Array.isArray(value) ? value : [value];
    const ignoreCase = mode === "insensitive" && list.every(Predicate.isString);
    const left = ignoreCase ? `lower(${column})` : column;
    const cased = <T>(item: T) => bind(ignoreCase ? String(item).toLowerCase() : item);
    const like = (text: string) => `${column} ${ignoreCase ? "ILIKE" : "LIKE"} ${bind(text)}`;

    switch (operator) {
      case "in":
      case "not_in":
        return `${left} ${operator === "in" ? "IN" : "NOT IN"} (${list.map(cased).join(", ")})`;
      case "contains":
        return like(`%${String(value)}%`);
      case "starts_with":
        return like(`${String(value)}%`);
      case "ends_with":
        return like(`%${String(value)}`);
      case "eq":
      case "ne":
        return value === null
          ? `${column} IS ${operator === "eq" ? "" : "NOT "}NULL`
          : `${left} ${comparisons[operator]} ${cased(value)}`;
      default:
        return `${column} ${comparisons[operator]} ${bind(value)}`;
    }
  };

  /** Everything joined by AND must hold, and at least one of what is joined by OR. */
  const matching = (parts: readonly CleanedWhere[] = []) =>
    (["AND", "OR"] as const)
      .flatMap((connector) => {
        const joined = parts.flatMap((part) =>
          (part.connector ?? "AND") === connector ? [condition(part)] : [],
        );

        return joined.length > 0 ? [`(${joined.join(` ${connector} `)})`] : [];
      })
      .join(" AND ");

  const where = (parts: readonly CleanedWhere[] = []) => {
    const conditions = matching(parts);

    return conditions && ` WHERE ${conditions}`;
  };

  return {
    values,
    bind,
    where,
    /** At most one of the rows that match, checked again as it is changed. */
    whereOne: (parts: readonly CleanedWhere[]) => {
      const chosen = `${id} IN (SELECT ${id} FROM ${table(model)}${where(parts)} LIMIT 1)`;

      return ` WHERE ${[matching(parts), chosen].filter(Boolean).join(" AND ")}`;
    },
    assign: <T extends Record<string, unknown>>(data: T) =>
      Object.entries(data).flatMap(([column, value]) =>
        value === undefined ? [] : [{ column: quoted(column), value: bind(value) }],
      ),
    columns: (select?: readonly string[]) =>
      select?.length ? select.map((field) => quoted(columnOf(field))).join(", ") : "*",
  };
}

const setting = (parts: readonly { readonly column: string; readonly value: string }[]) =>
  parts.map(({ column, value }) => `${column} = ${value}`).join(", ");

const refuseJoin = (join: Find["join"]) => {
  if (join) throw new Error("The auth adapter does not join tables. Leave Better Auth joins off.");
};

/**
 * Better Auth's tables in the `auth` schema, over a query function. It does what the Kysely
 * adapter did for PostgreSQL, without a whole query builder in every Worker that reads a session.
 */
export const authAdapter = (run: RunAuthQuery) =>
  createAdapterFactory({
    config: {
      adapterId: "junkyard-auth",
      adapterName: "Junkyard Index auth",
      supportsBooleans: true,
      supportsDates: true,
      supportsJSON: true,
      supportsUUIDs: true,
      supportsArrays: false,
      transaction: false,
    },
    adapter: ({ getFieldName }): CustomAdapter => {
      const start = (model: string, key = model) =>
        statement((field) => getFieldName({ model: key, field }), model);

      return {
        async create({ data, model, modelKey }) {
          const query = start(model, modelKey);
          const set = query.assign(data);

          const [row] = await run<typeof data>(
            `INSERT INTO ${table(model)} (${set.map(({ column }) => column).join(", ")})
              VALUES (${set.map(({ value }) => value).join(", ")}) RETURNING *`,
            query.values,
          );

          if (!row) throw new Error(`The database did not return the new ${model} row.`);

          return row;
        },
        async findOne<T>({ model, modelKey, where, select, join }: Find) {
          refuseJoin(join);
          const query = start(model, modelKey);

          const [row] = await run<T>(
            `SELECT ${query.columns(select)} FROM ${table(model)}${query.where(where)}`,
            query.values,
          );

          return row ?? null;
        },
        async findMany<T>({
          model,
          modelKey = model,
          where,
          limit,
          select,
          sortBy,
          offset,
          join,
        }: FindMany) {
          refuseJoin(join);
          const query = start(model, modelKey);

          const order = sortBy
            ? ` ORDER BY ${quoted(getFieldName({ model: modelKey, field: sortBy.field }))} ${sortBy.direction === "desc" ? "DESC" : "ASC"}`
            : "";

          const text = `SELECT ${query.columns(select)} FROM ${table(model)}${query.where(where)}${order}`;
          const page = ` LIMIT ${query.bind(limit)}${offset === undefined ? "" : ` OFFSET ${query.bind(offset)}`}`;

          return [...(await run<T>(text + page, query.values))];
        },
        async count({ model, modelKey, where }) {
          const query = start(model, modelKey);

          const [row] = await run<{ readonly count: number }>(
            `SELECT count(*)::int AS count FROM ${table(model)}${query.where(where)}`,
            query.values,
          );

          return row?.count ?? 0;
        },
        async update<T>({ model, modelKey, where, update }: Update<T>) {
          if (where.length === 0) return null;
          const query = start(model, modelKey);
          const set = setting(query.assign(Object(update)));

          const [row] = await run<T>(
            `UPDATE ${table(model)} SET ${set}${query.where(where)} RETURNING *`,
            query.values,
          );

          return row ?? null;
        },
        async updateMany({ model, modelKey, where, update }) {
          const query = start(model, modelKey);
          const set = setting(query.assign(update));

          const rows = await run(
            `UPDATE ${table(model)} SET ${set}${query.where(where)} RETURNING 1`,
            query.values,
          );

          return rows.length;
        },
        async delete({ model, modelKey, where }) {
          const query = start(model, modelKey);
          await run(`DELETE FROM ${table(model)}${query.where(where)}`, query.values);
        },
        async deleteMany({ model, modelKey, where }) {
          const query = start(model, modelKey);

          const rows = await run(
            `DELETE FROM ${table(model)}${query.where(where)} RETURNING 1`,
            query.values,
          );

          return rows.length;
        },
        async consumeOne<T>({ model, modelKey, where }: Consume) {
          const query = start(model, modelKey);

          const [row] = await run<T>(
            `DELETE FROM ${table(model)}${query.whereOne(where)} RETURNING *`,
            query.values,
          );

          return row ?? null;
        },
        async incrementOne<T>({ model, modelKey, where, increment, set = {} }: Increment) {
          const query = start(model, modelKey);

          const added = Object.entries(increment).map(([field, by]) => ({
            column: quoted(field),
            value: `${quoted(field)} + ${query.bind(by)}`,
          }));

          const [row] = await run<T>(
            `UPDATE ${table(model)} SET ${setting([...query.assign(set), ...added])}${query.whereOne(where)} RETURNING *`,
            query.values,
          );

          return row ?? null;
        },
      };
    },
  });

type Find = Parameters<CustomAdapter["findOne"]>[0];

type FindMany = Parameters<CustomAdapter["findMany"]>[0];

type Update<T> = Parameters<CustomAdapter["update"]>[0] & { readonly update: T };

type Consume = Parameters<NonNullable<CustomAdapter["consumeOne"]>>[0];

type Increment = Parameters<NonNullable<CustomAdapter["incrementOne"]>>[0];
