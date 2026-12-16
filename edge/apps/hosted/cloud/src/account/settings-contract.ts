import { Schema } from "effect";

export const AccountSettingsAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("update_location"),
    mode: Schema.Literal("auto"),
  }),
  Schema.Struct({
    kind: Schema.Literal("update_location"),
    mode: Schema.Literal("zip"),
    zipCode: Schema.NonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal("verify_discord") }),
  Schema.Struct({ kind: Schema.Literal("disconnect_discord") }),
  Schema.Struct({ kind: Schema.Literal("refresh_avatar") }),
  Schema.Struct({ kind: Schema.Literal("delete_account") }),
]);

export type AccountSettingsAction = typeof AccountSettingsAction.Type;
