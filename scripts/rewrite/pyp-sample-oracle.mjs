// Execute from the pinned checkout or candidate crawler package (see pyp-sample.sh).
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, repo, native, output] = process.argv.slice(2);
const load = (root, file) => import(pathToFileURL(join(root, file)).href);
const cwd = process.cwd();
globalThis.fetch = () => {
  throw new Error("The PYP sample oracle has no external transport.");
};

try {
  const locations = await Bun.file(
    join(native, "riverside-location.json"),
  ).json();
  const filter = await Bun.file(join(native, "riverside-filter.json")).json();
  const code = "1290";
  if (
    locations.length !== 1 ||
    locations[0].LocationCode !== code ||
    !filter.Success ||
    filter.ResponseData.Request.YardCode.length !== 1 ||
    filter.ResponseData.Request.YardCode[0] !== code ||
    filter.ResponseData.Request.PageSize !== 500 ||
    filter.ResponseData.Request.PageNumber !== 1 ||
    filter.ResponseData.Vehicles.length !== 2 ||
    !filter.ResponseData.Vehicles.every((v) => v.YardCode === code)
  ) {
    throw new Error("The recorded sample scope changed.");
  }
  if (mode === "pinned") {
    const { decodePypLocations, decodePypFilterResponse } = await load(
      cwd,
      "src/server/ingestion/pyp-api.ts",
    );
    const { transformPypVehicle } = await load(
      cwd,
      "src/server/ingestion/pyp-transform.ts",
    );
    const { pypYard } = await load(
      cwd,
      "src/server/ingestion/yard-metadata.ts",
    );
    const decoded = decodePypLocations(locations);
    const byCode = new Map(decoded.map((y) => [y.locationCode, y]));
    const vehicles = decodePypFilterResponse(filter).ResponseData.Vehicles.map(
      (v) => transformPypVehicle(v, byCode),
    );
    if (
      decoded.length !== 1 ||
      vehicles.length !== 2 ||
      vehicles.some((v) => !v) ||
      vehicles.filter((v) => v.section && v.row && v.space).length !== 1
    )
      throw new Error(
        "Pinned transformation no longer matches the recorded sample scope.",
      );
    await Bun.write(
      output,
      JSON.stringify({ yards: decoded.map(pypYard), vehicles }),
    );
  } else if (mode === "compare") {
    const { Schema, Effect } = await import("effect");
    const { PypLocation, PypFilterResponse } = await load(
      cwd,
      "src/pyp/native.ts",
    );
    const { pypYard, transformPypVehicle } = await load(
      cwd,
      "src/pyp/vehicle.ts",
    );
    const decoded = await Effect.runPromise(
      Schema.decodeUnknownEffect(Schema.Array(PypLocation))(locations),
    );
    const response = await Effect.runPromise(
      Schema.decodeUnknownEffect(PypFilterResponse)(filter),
    );
    const vehicles = response.ResponseData.Vehicles.map((v) =>
      transformPypVehicle(v, decoded[0]),
    );
    const { comparePypSample } = await load(
      repo,
      "scripts/rewrite/pyp-sample-judge.mjs",
    );
    const result = comparePypSample(await Bun.file(output).json(), {
      yards: decoded.map(pypYard),
      vehicles,
    });
    console.log(JSON.stringify(result));
    if (result.differences) process.exitCode = 2;
  } else throw new Error("Unknown sample operation.");
} catch {
  console.error(
    "PYP sample " +
      mode +
      " failed. Check frozen dependencies, the pinned fixture and the native decode contract.",
  );
  process.exitCode = 1;
}
