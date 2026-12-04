import {
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
  DEC05_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";

const roles = {
  [FIRST_SEARCH_WINDOW]: {
    buyer: "BUYER_HOUR_EXPORT_TOKEN_SHA256",
    ssr: "SSR_HOUR_EXPORT_TOKEN_SHA256",
    receipt: "OBSERVATION_RECEIPT_TOKEN_SHA256",
    candidate: "CANDIDATE_RELAY_TOKEN_SHA256",
  },
  [NEXT_SEARCH_WINDOW]: {
    buyer: "BUYER_HOUR_EXPORT_NEXT_TOKEN_SHA256",
    ssr: "SSR_HOUR_EXPORT_NEXT_TOKEN_SHA256",
    receipt: "OBSERVATION_RECEIPT_TOKEN_SHA256_DEC03",
    candidate: "CANDIDATE_RELAY_TOKEN_SHA256_DEC03",
  },
  [DEC05_SEARCH_WINDOW]: {
    buyer: "BUYER_HOUR_EXPORT_DEC05_TOKEN_SHA256",
    ssr: "SSR_HOUR_EXPORT_DEC05_TOKEN_SHA256",
    receipt: "OBSERVATION_RECEIPT_TOKEN_SHA256_DEC05",
    candidate: "CANDIDATE_RELAY_TOKEN_SHA256_DEC05",
  },
} as const;

const verifierNames = [
  ...Object.values(roles).flatMap((slot) => Object.values(slot)),
  "BRISTOL_LOG_PROBE_TOKEN_SHA256",
  "BRISTOL_DEC03_ARCHIVE_PROBE_SHA256",
];

export function searchWindowVerifier(
  start: SearchWindowStart,
  role: keyof (typeof roles)[SearchWindowStart],
  config: Partial<NodeJS.ProcessEnv> = process.env,
) {
  const name = roles[start][role];
  const verifier = config[name];
  if (!verifier || start === FIRST_SEARCH_WINDOW) return verifier;
  return verifierNames.some(
    (other) => other !== name && config[other] === verifier,
  )
    ? undefined
    : verifier;
}
