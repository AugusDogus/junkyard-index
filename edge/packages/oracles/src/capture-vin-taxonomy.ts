import { Effect } from "effect";
import { captureRows } from "./capture-rows.ts";
import { CaptureFailed } from "./private-capture.ts";

const program = Effect.gen(function* () {
  const [source, output] = process.argv.slice(2);

  if (!source || !/^[a-z][a-z0-9_]{0,63}$/u.test(source) || !output)
    return yield* new CaptureFailed({
      message: "Pass a valid source code and a new private capture filename.",
    });

  // One statement captures the version marker, positive decodes and their active winners.
  const query = `SELECT record FROM (
    SELECT 0 AS group_order,'' AS vin,
      json_object('source','${source}','indexVersion',
        coalesce((SELECT version FROM search_index_schema WHERE index_name='vehicles'),0)) AS record
    UNION ALL
    SELECT 1,v.vin,json_object('vin',v.vin,'year',v.year,'pattern',c.pattern,
      'updatedAt',c.updated_at,'data',json(c.data)) AS record
    FROM vehicle v JOIN vin_decode_cache c ON c.pattern=
      'v2:'||substr(upper(trim(v.vin)),1,8)||substr(upper(trim(v.vin)),10,2)||
      CASE WHEN substr(upper(trim(v.vin)),3,1)='9' THEN substr(upper(trim(v.vin)),12,3) ELSE '' END||':'||v.year
    WHERE v.source='${source}' AND v.missing_since_at IS NULL AND c.data IS NOT NULL
      AND v.year BETWEEN 1981 AND 2100
      AND length(trim(v.vin))=17 AND upper(trim(v.vin)) NOT GLOB '*[^A-HJ-NPR-Z0-9]*'
      AND substr(upper(trim(v.vin)),10,1)=substr('ABCDEFGHJKLMNPRSTVWXY123456789',(v.year-1980)%30+1,1)
      AND json_extract(c.data,'$.year')=v.year
  ) ORDER BY group_order,vin` as const;

  return yield* captureRows(output, "VIN taxonomy", query);
});

console.log(JSON.stringify(await Effect.runPromise(program)));
