/**
 * Weekly order window (business plan: Fri–Sun for the first months, admin-configurable).
 * Days are getDay() numbers (0 = Sun … 6 = Sat). Times are India Standard Time.
 * Orders are accepted all day on window days, except the last day of a run closes at the cutoff time.
 * Keep in sync with mart-frontend/src/lib/orderWindow.ts.
 */
const IST_OFFSET_MIN = 330;

export function parseDays(s: string | undefined): number[] {
  return [...new Set((s ?? '').split(',').map((d) => Number(d.trim())).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
}

function istParts(now: Date) {
  const ist = new Date(now.getTime() + IST_OFFSET_MIN * 60_000);
  return { day: ist.getUTCDay(), minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
}

export function isOrderWindowOpen(daysSetting: string | undefined, cutoff: string | undefined, now = new Date()): boolean {
  const days = parseDays(daysSetting);
  if (days.length === 0 || days.length === 7) return true;
  const { day, minutes } = istParts(now);
  if (!days.includes(day)) return false;
  const isLastDay = !days.includes((day + 1) % 7);
  if (!isLastDay || !cutoff) return true;
  const [h, m] = cutoff.split(':').map(Number);
  return minutes < h * 60 + m;
}
