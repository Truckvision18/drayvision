import { formatClock } from '../navigation/format';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A camera image's time, for large type: "3:42:05 PM", or "Nov 6, 3:42:05 PM" if it is not from
 * today. Seconds matter for a camera that refreshes every 30 seconds.
 */
export function formatImageTime(iso: string, now: Date): string {
  const d = new Date(iso);
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? formatClock(d, true) : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${formatClock(d, true)}`;
}

/** How old an image or report is: "just now", "4 min ago", "2 h ago". */
export function formatAge(iso: string, now: Date): string {
  const s = Math.max(0, (now.getTime() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ago`;
  return `${Math.floor(min / 60)} h ago`;
}
