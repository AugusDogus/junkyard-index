const horizon = 60 * 86400000;

export function freshAddition(date: number, asOf: number) {
  return date <= asOf && date >= asOf - horizon;
}

export function selectFeed(arioNewest: number, legacyNewest: number | null, asOf: number) {
  const legacy =
    legacyNewest !== null && freshAddition(legacyNewest, asOf) ? legacyNewest : -Infinity;

  if (!freshAddition(arioNewest, asOf)) return legacy === -Infinity ? "stale" : "legacy";

  return arioNewest >= legacy ? "ario" : "legacy";
}
