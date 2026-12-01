import { candidateObservation } from "~/server/rewrite-candidate/vercel-relay";

export const dynamic = "force-dynamic";
export const maxDuration = 45;

export {
  candidateObservation as GET,
  candidateObservation as POST,
  candidateObservation as PUT,
};
