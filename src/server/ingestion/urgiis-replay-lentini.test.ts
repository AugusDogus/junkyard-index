import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  testUrgiisReplay,
  URGIIS_LENTINI_REPLAY,
} from "./urgiis-replay-test-support";

for (const tenant of URGIIS_TENANTS)
  if (tenant.code === URGIIS_LENTINI_REPLAY) testUrgiisReplay(tenant);
