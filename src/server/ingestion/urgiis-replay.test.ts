import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  testUrgiisReplay,
  URGIIS_LARGE_REPLAYS,
  URGIIS_LENTINI_REPLAY,
} from "./urgiis-replay-test-support";

for (const tenant of URGIIS_TENANTS)
  if (
    tenant.code !== URGIIS_LENTINI_REPLAY &&
    !URGIIS_LARGE_REPLAYS.includes(tenant.code)
  )
    testUrgiisReplay(tenant);
