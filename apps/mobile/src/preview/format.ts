import type { StreetImage } from '@drayvision/shared';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Captured May 2, 2026" — or "Captured Jul 2019" when the provider only gives the month (Google). UTC dates. */
export function captureLabel(img: Pick<StreetImage, 'captured_at' | 'captured_precision'>): string {
  const d = new Date(img.captured_at);
  const month = MONTHS[d.getUTCMonth()];
  return img.captured_precision === 'MONTH' ? `Captured ${month} ${d.getUTCFullYear()}` : `Captured ${month} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** The labels an old or distant image must carry next to its capture date — never presented as current. */
export function imageCaveats(img: Pick<StreetImage, 'age' | 'proximity' | 'distance_m'>, targetNoun: string): string[] {
  const out: string[] = [];
  if (img.age === 'OLD') out.push('Older image — the site may have changed');
  if (img.proximity === 'DISTANT') out.push(`Taken ${img.distance_m} m from the ${targetNoun}`);
  return out;
}

/** Report age: "just now", "20 min ago", "3 h ago", "2 d ago". */
export function ageText(ageS: number): string {
  if (ageS < 60) return 'just now';
  const min = Math.floor(ageS / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}
