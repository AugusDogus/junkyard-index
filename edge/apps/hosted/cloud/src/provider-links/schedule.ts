import { Config, Schema } from "effect";

export const monitorSchedule = "30 16 * * *";
export const monitorModeName = "PROVIDER_LINK_MONITOR_MODE";

export const monitorMode = Config.schema(
  Schema.Literals(["disabled", "overlap", "owner"]),
  monitorModeName,
).pipe(Config.withDefault("disabled"));

export function scheduledRun(at: number) {
  const day = new Date(at).toISOString().slice(0, 10);

  return { id: "provider-links-" + day, params: { at: Date.parse(day + "T16:30:00.000Z") } };
}
