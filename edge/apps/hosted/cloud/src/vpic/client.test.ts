import { expect, test } from "bun:test";
import { Effect } from "effect";
import { decodeVpicBatch, parseVpicResponse, vinIdentity, type VpicTransport } from "./client.ts";

test("parses NHTSA vPIC batch rows into enriched VinDecode specs", () => {
  const id = vinIdentity("JF1VA1A68F9801234", 2015);
  expect(id).not.toBeNull();

  if (!id) return;

  const decoded = parseVpicResponse(
    {
      Results: [
        {
          VIN: id.vin,
          ErrorCode: "0",
          Make: "SUBARU",
          Model: "WRX",
          ModelYear: "2015",
          Trim: "Limited",
          Series: "Base",
          Series2: null,
          DriveType: "AWD/All-Wheel Drive",
          ElectrificationLevel: "",
          BodyClass: "Sedan/Saloon",
          DisplacementL: "2.0",
          EngineCylinders: "4",
          EngineConfiguration: "Horizontally Opposed (Boxer)",
          FuelTypePrimary: "Gasoline",
          Turbo: "Yes",
          TransmissionStyle: "Manual/Standard",
          TransmissionSpeeds: "6",
        },
      ],
    },
    [id],
  );

  expect(decoded.get(id.key)).toEqual({
    make: "Subaru",
    model: "WRX",
    year: 2015,
    trim: "Limited",
    series: "Base",
    series2: null,
    driveType: "AWD/All-Wheel Drive",
    electrificationLevel: null,
    bodyClass: "Sedan/Saloon",
    displacementL: "2.0",
    engineCylinders: 4,
    engineConfiguration: "Horizontally Opposed (Boxer)",
    fuelType: "Gasoline",
    turbo: true,
    transmissionStyle: "Manual/Standard",
    transmissionSpeeds: 6,
  });
});

test("decodeVpicBatch retries transient 503 responses and parses the winning batch", async () => {
  const id = vinIdentity("1FTPW14506KD19655", 2006);
  expect(id).not.toBeNull();

  if (!id) return;

  let calls = 0;

  const transport: VpicTransport = async () => {
    calls++;

    if (calls === 1) return new Response("busy", { status: 503 });

    return Response.json({
      Results: [
        {
          VIN: id.vin,
          ErrorCode: "1",
          Make: "FORD",
          Model: "F-150",
          ModelYear: "2006",
          Trim: "King Ranch",
          DriveType: "4WD/4-Wheel Drive/4x4",
          DisplacementL: "5.4",
          EngineCylinders: "8",
          EngineConfiguration: "V-Shaped",
          FuelTypePrimary: "Gasoline",
          Turbo: "No",
          TransmissionStyle: "Automatic",
          TransmissionSpeeds: "4",
        },
      ],
    });
  };

  const result = await Effect.runPromise(decodeVpicBatch([id], transport, () => Effect.void));
  expect(calls).toBe(2);
  expect(result.status).toBe("complete");
  expect(result.decodes.get(id.key)).toMatchObject({
    make: "Ford",
    model: "F-150",
    driveType: "4WD/4-Wheel Drive/4x4",
    engineCylinders: 8,
    turbo: false,
    transmissionStyle: "Automatic",
    transmissionSpeeds: 4,
  });
});
