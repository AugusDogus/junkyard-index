import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  testUrgiisReplay,
  URGIIS_LARGE_REPLAYS,
} from "./urgiis-replay-test-support";

for (const tenant of URGIIS_TENANTS)
  if (URGIIS_LARGE_REPLAYS.includes(tenant.code)) testUrgiisReplay(tenant);
