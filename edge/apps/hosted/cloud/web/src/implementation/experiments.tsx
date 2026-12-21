import { Experiments, type ExperimentAssignments } from "@junkyard-index/marketing/experiments";
import { createContext, useContext, type ReactNode } from "react";

const ExperimentsContext = createContext<ExperimentAssignments>(Experiments.defaults);

export function ExperimentsProvider({
  value,
  children,
}: {
  readonly value: ExperimentAssignments;
  readonly children: ReactNode;
}) {
  return <ExperimentsContext.Provider value={value}>{children}</ExperimentsContext.Provider>;
}

export function useExperiments(): ExperimentAssignments {
  return useContext(ExperimentsContext);
}
