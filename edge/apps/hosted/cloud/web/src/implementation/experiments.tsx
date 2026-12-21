import { Experiments, type ExperimentAssignments } from "@junkyard-index/marketing/experiments";
import {
  PartsAffiliate,
  type PartsAffiliateConfig,
} from "@junkyard-index/marketing/parts-affiliate";
import { createContext, useContext, type ReactNode } from "react";

const ExperimentsContext = createContext<ExperimentAssignments>(Experiments.defaults);
const AffiliateContext = createContext<PartsAffiliateConfig>(PartsAffiliate.defaults);

export function ExperimentsProvider({
  value,
  affiliate,
  children,
}: {
  readonly value: ExperimentAssignments;
  readonly affiliate: PartsAffiliateConfig;
  readonly children: ReactNode;
}) {
  return (
    <ExperimentsContext.Provider value={value}>
      <AffiliateContext.Provider value={affiliate}>{children}</AffiliateContext.Provider>
    </ExperimentsContext.Provider>
  );
}

export function useExperiments(): ExperimentAssignments {
  return useContext(ExperimentsContext);
}

export function usePartsAffiliate(): PartsAffiliateConfig {
  return useContext(AffiliateContext);
}
