/** Small, dependency-free geo helpers (WGS84 lat/lng). Polygons are [[lat, lng], ...]. */
export type LatLng = [number, number];

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/** Ray-casting point-in-polygon. Accurate enough for village / mandal sized zones. */
export function pointInPolygon(lat: number, lng: number, polygon: LatLng[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i];
    const [yj, xj] = polygon[j];
    const crosses = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

/** Great-circle distance in metres */
export function distanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Validates and normalises a polygon coming from the admin map */
export function parsePolygon(value: unknown): LatLng[] | null {
  if (!Array.isArray(value) || value.length < 3 || value.length > 500) return null;
  const pts: LatLng[] = [];
  for (const p of value) {
    if (!Array.isArray(p) || p.length !== 2 || !isValidLatLng(p[0], p[1])) return null;
    pts.push([Math.round(p[0] * 1e6) / 1e6, Math.round(p[1] * 1e6) / 1e6]);
  }
  return pts;
}
