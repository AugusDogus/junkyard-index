export const count = (value: number) => value.toLocaleString("en-US");

export const plural = (value: number, one: string, many: string) =>
  count(value) + " " + (value === 1 ? one : many);

const dates = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export const date = (value: number) => dates.format(value);
