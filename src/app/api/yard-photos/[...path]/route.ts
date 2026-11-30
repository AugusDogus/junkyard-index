import { yardPhotoRelayResponse } from "~/server/yard-photo-relay-response";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  return yardPhotoRelayResponse(path);
}
