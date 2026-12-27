import {
  PartsAffiliate,
  type PartsAffiliateConfig,
} from "@junkyard-index/marketing/parts-affiliate";
import { createContext, useContext, type ReactNode } from "react";

const AffiliateContext = createContext<PartsAffiliateConfig>(PartsAffiliate.defaults);

export function PartsAffiliateProvider({
  affiliate,
  children,
}: {
  readonly affiliate: PartsAffiliateConfig;
  readonly children: ReactNode;
}) {
  return <AffiliateContext.Provider value={affiliate}>{children}</AffiliateContext.Provider>;
}

export function usePartsAffiliate(): PartsAffiliateConfig {
  return useContext(AffiliateContext);
}
