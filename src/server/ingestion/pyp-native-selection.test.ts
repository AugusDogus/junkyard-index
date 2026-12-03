import { expect, test } from "bun:test";
import { observePypStep, pypNativeCaptureDay } from "./pyp-field-step";

test("only the selected ordinary PYP production pass retains native input", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const names = ["VERCEL", "VERCEL_ENV", "PYP_FIELD_DAY", "PYP_CENSUS_DAY"];
  const previous = names.map((name) => [name, process.env[name]] as const);
  let reads = 0;
  const run = async (
    source: string,
    scheduleKey: string | null,
    startDay = day,
  ) => {
    reads++;
    return {
      source,
      scheduleKey,
      startedAt: new Date(startDay + "T07:00:00Z"),
    };
  };
  const selected = (source: string, scheduled: string | null, startDay = day) =>
    pypNativeCaptureDay(() => run(source, scheduled, startDay));
  try {
    delete process.env.PYP_FIELD_DAY;
    process.env.PYP_CENSUS_DAY = day;
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    expect(await selected("pyp", day)).toBeNull();
    await observePypStep(
      async () => {
        process.env.VERCEL_ENV = "preview";
        expect(await selected("pyp", day)).toBeNull();
        process.env.VERCEL_ENV = "production";
        delete process.env.VERCEL;
        expect(await selected("pyp", day)).toBeNull();
        process.env.VERCEL = "1";
        process.env.PYP_CENSUS_DAY = yesterday;
        expect(await selected("pyp", day)).toBeNull();
        expect(reads).toBe(0);
        process.env.PYP_CENSUS_DAY = day;
        expect(await selected("pyp", day)).toBe(day);
        expect(await selected("all", day)).toBeNull();
        expect(await selected("pyp", null)).toBeNull();
        expect(await selected("pyp", yesterday)).toBeNull();
        expect(await selected("pyp", day, yesterday)).toBeNull();
        expect(
          await pypNativeCaptureDay(() =>
            Promise.reject(new Error("private detail")),
          ),
        ).toBeNull();
      },
      async () => {},
      true,
    );
    process.env.PYP_FIELD_DAY = day;
    expect(
      await pypNativeCaptureDay(() =>
        Promise.reject(new Error("field looked up a schedule")),
      ),
    ).toBe(day);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
