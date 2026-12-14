import { PHOTO_LABEL_TEXT, type Contribution, type ContributionStatus } from '@drayvision/shared';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Nov 2, 2026" (UTC). */
export function dayText(iso: string): string {
  const d = new Date(iso);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** Where a contribution stands, in the contributor's words. */
export const STATUS_TEXT: Record<ContributionStatus, string> = {
  PENDING_MODERATION: 'Waiting for a moderator',
  OPEN_FOR_VALIDATION: 'Waiting for other drivers to confirm',
  APPROVED: 'Verified — other drivers can see it',
  NEEDS_REVIEW: 'Disputed — a reviewer is checking',
  REJECTED: 'Not approved',
  RETIRED: 'Retired',
  LIVE: 'Live for other drivers',
  EXPIRED: 'Expired',
};

/** "Photo · Truck entrance, Security gate" / "Note" / "Condition · Entrance blocked". */
export function contributionTitle(c: Contribution): string {
  if (c.kind === 'PHOTO' && c.photo) return `Photo · ${c.photo.labels.map((l) => PHOTO_LABEL_TEXT[l]).join(', ')}`;
  if (c.kind === 'CONDITION' && c.condition) return `Condition · ${c.condition.kind === 'ENTRANCE_BLOCKED' ? 'Entrance blocked' : c.condition.kind === 'CONSTRUCTION' ? 'Construction' : `Unusual wait (${c.condition.wait_minutes ?? '?'} min)`}`;
  return 'Note';
}

/** What happens next after sending, said plainly (no promises the server doesn't make). */
export function sentText(c: Contribution): string {
  switch (c.status) {
    case 'OPEN_FOR_VALIDATION':
      return 'Thanks — other drivers can now confirm this entrance. Navigation uses it once it’s confirmed or a moderator approves it.';
    case 'PENDING_MODERATION':
      return c.kind === 'PHOTO'
        ? 'Thanks — a moderator will review it. Faces and plates are blurred before anyone else sees it.'
        : 'Thanks — a moderator will review it before other drivers see it.';
    case 'LIVE':
      return c.condition?.expires_at ? `Thanks — other drivers see this, marked “not yet validated”, until ${dayText(c.condition.expires_at)}.` : 'Thanks — other drivers can see this now.';
    default:
      return 'Thanks — sent.';
  }
}
