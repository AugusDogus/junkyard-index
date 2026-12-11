export function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const radians = Math.PI / 180;

  const factor =
    Math.sin(((b.lat - a.lat) * radians) / 2) ** 2 +
    Math.cos(a.lat * radians) *
      Math.cos(b.lat * radians) *
      Math.sin(((b.lng - a.lng) * radians) / 2) ** 2;

  return 3959 * 2 * Math.atan2(Math.sqrt(factor), Math.sqrt(Math.max(0, 1 - factor)));
}
