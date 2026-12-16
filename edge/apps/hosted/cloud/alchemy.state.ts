import * as Alchemy from "alchemy";
import { postgresState } from "alchemy/State/PostgresState";
import { Config } from "effect";

export const stackState = process.env.ALCHEMY_STATE_DATABASE_URL
  ? postgresState({
      url: Config.Redacted("ALCHEMY_STATE_DATABASE_URL"),
      lockKeyPrefix: "jyi-alchemy",
    })
  : Alchemy.localState();
