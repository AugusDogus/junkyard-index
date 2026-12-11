import { Effect } from "effect";
import { captureRows } from "./capture-rows.ts";
import { CaptureFailed } from "./private-capture.ts";

// A single read statement gives all four relations the same snapshot.
const query = `SELECT record FROM (
  SELECT 0 AS seq, index_name AS first, 0 AS second, json_object('table','index_schema','row',json_object('index_name',index_name,'version',version)) AS record
    FROM search_index_schema WHERE index_name='vehicles'
  UNION ALL SELECT 1,source,location_code,json_object('table','yard_arrival_baseline','row',json_object('source',source,'location_code',location_code,'established_at',established_at)) FROM yard_arrival_baseline
  UNION ALL SELECT 2,vin,departed_at,json_object('table','vehicle_departure','row',json_object('vin',vin,'source',source,'location_code',location_code,'year',year,'make',make,'model',model,'available_date',available_date,'first_seen_at',first_seen_at,'first_sighting',first_sighting,'departed_at',departed_at,'recorded_at',recorded_at)) FROM vehicle_departure
  UNION ALL SELECT 3,pattern,0,json_object('table','vin_decode_cache','row',json_object('pattern',pattern,'data',json(data),'retry_after',retry_after,'updated_at',updated_at)) FROM vin_decode_cache
) ORDER BY seq,first,second` as const;

console.log(
  await Effect.runPromise(
    Effect.gen(function* () {
      const path = process.argv[2];

      if (!path)
        return yield* new CaptureFailed({
          message: "Pass a new private filename for the production publication history.",
        });

      return yield* captureRows(path, "publication history", query);
    }),
  ),
);
