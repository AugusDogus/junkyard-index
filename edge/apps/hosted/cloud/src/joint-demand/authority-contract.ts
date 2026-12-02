import type { NativeAttempt } from "../native-archive/contract.ts";

export type JointBinding = Pick<
  NativeAttempt,
  "day" | "method" | "url" | "localYards" | "requestBodySha256" | "logicalKeySha256"
> & {
  source: "pullapart";
  locatorSha256: string;
  allowNotFound: boolean;
};
