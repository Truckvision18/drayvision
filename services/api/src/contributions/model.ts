import {
  ContributionSchema,
  isVerifiedEntrance,
  type ConditionReportCreateSchema,
  type Contribution,
  type ContributionStatus,
  type Facility,
  type ModerationDecisionSchema,
  type NoteContributionCreateSchema,
  type PhotoContributionCreateSchema,
  type PhotoChecks,
  type PhotoLabel,
  type TruckEntrance,
  type ValidationVerdict,
} from '@drayvision/shared';
import type { z } from 'zod';

export type PhotoInput = z.output<typeof PhotoContributionCreateSchema>;
export type NoteInput = z.output<typeof NoteContributionCreateSchema>;
export type ConditionInput = z.output<typeof ConditionReportCreateSchema>;
export type Decision = z.output<typeof ModerationDecisionSchema>;

/**
 * Pure state machine for contributions and driver entrances (Phase 10). The service applies the
 * returned facility effects; nothing here touches storage.
 */
export class ContributionStateError extends Error {
  constructor(
    readonly id: string,
    readonly from: string,
    readonly to: string,
    message?: string,
  ) {
    super(message ?? `Contribution ${id} is ${from}; it can't be ${to}.`);
  }
}

/** What a contribution's new state does to its facility. */
export type FacilityEffect =
  /** A pin became a DRIVER_VERIFIED entrance. */
  | { kind: 'VERIFY_ENTRANCE'; contributionId: string; via: 'MODERATOR' | 'DRIVER_CONFIRMATIONS'; verifiedBy: string }
  /** A driver or moderator confirmed a verified entrance is still right (refreshes last_confirmed_at). */
  | { kind: 'CONFIRM_ENTRANCE'; entranceId: string }
  /** Raise NEEDS_REVIEW on an entrance. */
  | { kind: 'FLAG_ENTRANCE'; entranceId: string; reason: 'REPORTED_MOVED_OR_CLOSED' | 'REPORTED_WRONG'; raisedBy: { kind: 'CONTRIBUTION' | 'VALIDATION'; id: string } }
  /** Clear a dispute raised by this contribution / validation (unless another is still open). */
  | { kind: 'CLEAR_ENTRANCE_REVIEW'; entranceId: string }
  /** Take an entrance out of the facility (moved / closed / wrong / withdrawn). */
  | { kind: 'RETIRE_ENTRANCE'; entranceId: string }
  /** A moderated note joins the facility's notes. */
  | { kind: 'ADD_NOTE'; contributionId: string };

export const ENTRANCE_LABELS: readonly PhotoLabel[] = ['TRUCK_ENTRANCE', 'ENTRANCE_MOVED_CLOSED'];

/** The pin proposes a (new) truck entrance. */
export const proposesEntrance = (c: Contribution): boolean => c.photo?.pin != null && (c.photo.labels.includes('TRUCK_ENTRANCE') || c.photo.labels.includes('ENTRANCE_MOVED_CLOSED'));
export const reportsMovedOrClosed = (c: Contribution): boolean => c.photo?.labels.includes('ENTRANCE_MOVED_CLOSED') === true;

/** Conditions expire on their own: no job needed for a report to stop showing. */
export function effectiveStatus(c: Contribution, now: Date): ContributionStatus {
  if (c.status === 'LIVE' && c.condition && Date.parse(c.condition.expires_at) <= now.getTime()) return 'EXPIRED';
  return c.status;
}

export function withEffectiveStatus(c: Contribution, now: Date): Contribution {
  const status = effectiveStatus(c, now);
  return status === c.status ? c : { ...c, status };
}

const base = (id: string, accountId: string, facilityId: string, now: Date) => {
  const at = now.toISOString();
  return {
    id,
    account_id: accountId,
    facility_id: facilityId,
    last_confirmed_at: null,
    verified_via: null,
    photo: null,
    note: null,
    condition: null,
    confirmations: 0,
    disputes: 0,
    dispute_reason: null,
    moderation: [],
    round_started_at: at,
    created_at: at,
    updated_at: at,
  };
};

export interface ProcessedPhotoRecord {
  imagePath: string;
  width: number;
  height: number;
  capturedAt: string;
  checks: PhotoChecks;
  redaction: { detector: string; faces: number; plates: number; processed_at: string };
  original: { retained: boolean; delete_by: string | null; deleted_at: string | null };
}

/**
 * After processing. An ESTABLISHED driver's entrance pin opens for validation (2 independent
 * confirmations or a moderator). Everything else, and everything from a NEW account, waits for a
 * moderator. A moved / closed report always goes to a moderator: it can retire an entrance.
 */
export function newPhotoContribution(args: { id: string; accountId: string; input: PhotoInput; processed: ProcessedPhotoRecord; established: boolean; reportedEntranceId: string | null; now: Date }): Contribution {
  const { input, processed } = args;
  const openForValidation = args.established && input.pin !== null && input.labels.includes('TRUCK_ENTRANCE') && !input.labels.includes('ENTRANCE_MOVED_CLOSED');
  return ContributionSchema.parse({
    ...base(args.id, args.accountId, input.facility_id, args.now),
    kind: 'PHOTO',
    status: openForValidation ? 'OPEN_FOR_VALIDATION' : 'PENDING_MODERATION',
    captured_at: processed.capturedAt,
    photo: {
      labels: input.labels,
      pin: input.pin,
      entrance_street: input.entrance_street,
      reported_entrance_id: args.reportedEntranceId,
      note: input.note,
      image_path: processed.imagePath,
      width: processed.width,
      height: processed.height,
      checks: processed.checks,
      redaction: processed.redaction,
      original: processed.original,
      entrance_id: null,
    },
    feedback: openForValidation
      ? 'Thanks — your photo is processed (faces and plates blurred). Other drivers can now confirm the entrance; a moderator may also review it.'
      : 'Thanks — your photo is processed (faces and plates blurred) and is waiting for a moderator. Nothing is public until it is approved.',
  });
}

export function newNoteContribution(args: { id: string; accountId: string; input: NoteInput; now: Date }): Contribution {
  const { input } = args;
  return ContributionSchema.parse({
    ...base(args.id, args.accountId, input.facility_id, args.now),
    kind: 'NOTE',
    status: 'PENDING_MODERATION',
    captured_at: input.observed_at ?? args.now.toISOString(),
    note: { hours_observed: input.hours_observed, check_in_procedure: input.check_in_procedure, staging_wait: input.staging_wait, free_text: input.free_text },
    feedback: 'Thanks — your note is waiting for a moderator. Nothing is public until it is approved.',
  });
}

/** Live at once (time-critical), labelled UNVALIDATED, and gone after the TTL. */
export function newConditionReport(args: { id: string; accountId: string; facilityId: string; input: ConditionInput; ttlSeconds: number; now: Date }): Contribution {
  return ContributionSchema.parse({
    ...base(args.id, args.accountId, args.facilityId, args.now),
    kind: 'CONDITION',
    status: 'LIVE',
    captured_at: args.now.toISOString(),
    condition: {
      kind: args.input.kind,
      wait_minutes: args.input.wait_minutes,
      note: args.input.note,
      expires_at: new Date(args.now.getTime() + args.ttlSeconds * 1000).toISOString(),
    },
    feedback: `Thanks — other drivers see this now, marked unvalidated. It expires on its own after ${Math.round(args.ttlSeconds / 3600)} hours.`,
  });
}

function touch(c: Contribution, now: Date, patch: Partial<Contribution>): Contribution {
  return ContributionSchema.parse({ ...c, ...patch, updated_at: now.toISOString() });
}

/**
 * A driver's validation of a contribution. `confirmers` = distinct ESTABLISHED accounts (not the
 * contributor) that said ENTRANCE_CORRECT in the current round, including this one.
 */
export function applyValidation(c: Contribution, verdict: ValidationVerdict, args: { confirmers: number; threshold: number; now: Date }): { next: Contribution; effects: FacilityEffect[] } {
  const { now } = args;
  const at = now.toISOString();
  if (c.kind !== 'PHOTO' || !c.photo) throw new ContributionStateError(c.id, c.kind, 'validated', 'Only photos and entrance pins can be confirmed.');
  const isEntrance = proposesEntrance(c);
  if (verdict !== 'PHOTO_OUTDATED' && !isEntrance) throw new ContributionStateError(c.id, c.status, 'validated', 'This photo has no entrance pin: you can only mark it outdated.');

  switch (c.status) {
    case 'OPEN_FOR_VALIDATION': {
      if (verdict === 'ENTRANCE_CORRECT') {
        if (args.confirmers >= args.threshold && c.disputes === 0) {
          const next = touch(c, now, { status: 'APPROVED', confirmations: args.confirmers, verified_via: 'DRIVER_CONFIRMATIONS', last_confirmed_at: at, feedback: `Verified — ${args.confirmers} other drivers confirmed your entrance. It is now the navigation target.` });
          return { next, effects: [{ kind: 'VERIFY_ENTRANCE', contributionId: c.id, via: 'DRIVER_CONFIRMATIONS', verifiedBy: `${args.confirmers} independent driver confirmations` }] };
        }
        return { next: touch(c, now, { confirmations: args.confirmers }), effects: [] };
      }
      // A contrary vote stops the automatic path: a moderator decides.
      return {
        next: touch(c, now, { status: 'PENDING_MODERATION', disputes: c.disputes + 1, dispute_reason: verdict === 'ENTRANCE_WRONG' ? 'ENTRANCE_WRONG' : 'PHOTO_OUTDATED', feedback: 'Another driver questioned this; a moderator will check it.' }),
        effects: [],
      };
    }
    case 'APPROVED': {
      if (verdict === 'ENTRANCE_CORRECT') {
        const effects: FacilityEffect[] = c.photo.entrance_id ? [{ kind: 'CONFIRM_ENTRANCE', entranceId: c.photo.entrance_id }] : [];
        return { next: touch(c, now, { confirmations: c.confirmations + 1, last_confirmed_at: at }), effects };
      }
      const reason = verdict === 'ENTRANCE_WRONG' ? 'ENTRANCE_WRONG' : 'PHOTO_OUTDATED';
      const effects: FacilityEffect[] =
        verdict === 'ENTRANCE_WRONG' && c.photo.entrance_id ? [{ kind: 'FLAG_ENTRANCE', entranceId: c.photo.entrance_id, reason: 'REPORTED_WRONG', raisedBy: { kind: 'CONTRIBUTION', id: c.id } }] : [];
      return { next: touch(c, now, { status: 'NEEDS_REVIEW', disputes: c.disputes + 1, dispute_reason: reason }), effects };
    }
    case 'NEEDS_REVIEW':
      // Recorded as evidence for the reviewer; the reviewer decides.
      return { next: touch(c, now, verdict === 'ENTRANCE_CORRECT' ? { confirmations: c.confirmations + 1 } : { disputes: c.disputes + 1 }), effects: [] };
    default:
      throw new ContributionStateError(c.id, c.status, 'validated', 'This contribution isn’t open for confirmation.');
  }
}

const OPEN_FOR_DECISION: readonly ContributionStatus[] = ['PENDING_MODERATION', 'OPEN_FOR_VALIDATION'];

function checkLabels(c: Contribution, labels: PhotoLabel[]): void {
  if (!c.photo) throw new ContributionStateError(c.id, c.kind, 'relabelled', 'Only photos have labels.');
  if (new Set(labels).size !== labels.length) throw new ContributionStateError(c.id, c.status, 'relabelled', 'Labels must be unique.');
  // Entrance labels decide what the contribution does to navigation: they can't change by an edit.
  for (const l of ENTRANCE_LABELS) {
    if (c.photo.labels.includes(l) !== labels.includes(l)) {
      throw new ContributionStateError(c.id, c.status, 'relabelled', `The ${l} label can't be added or removed by an edit: reject it with a reason instead.`);
    }
  }
  if (labels.includes('OTHER') && !c.photo.note) throw new ContributionStateError(c.id, c.status, 'relabelled', 'OTHER needs the contributor’s note.');
}

/** A moderator's decision on a contribution. Every decision is appended to `moderation` (and logged by the service). */
export function applyDecision(c: Contribution, d: Decision, now: Date): { next: Contribution; effects: FacilityEffect[] } {
  const at = now.toISOString();
  const record = { decision: d.decision, moderator: d.moderator, reason: d.reason, decided_at: at };
  const moderation = [...c.moderation, record];
  const status = effectiveStatus(c, now);

  switch (d.decision) {
    case 'APPROVE': {
      if (!OPEN_FOR_DECISION.includes(status)) throw new ContributionStateError(c.id, status, 'approved');
      if (d.labels) checkLabels(c, d.labels);
      const photo = c.photo && d.labels ? { ...c.photo, labels: d.labels } : c.photo;
      const next = touch(c, now, { status: 'APPROVED', photo, moderation, verified_via: 'MODERATOR', last_confirmed_at: at, dispute_reason: null, feedback: 'Approved by a moderator — thank you. Other drivers can see it now.' });
      const effects: FacilityEffect[] = [];
      if (reportsMovedOrClosed(c) && c.photo?.reported_entrance_id) effects.push({ kind: 'RETIRE_ENTRANCE', entranceId: c.photo.reported_entrance_id });
      if (proposesEntrance(c)) effects.push({ kind: 'VERIFY_ENTRANCE', contributionId: c.id, via: 'MODERATOR', verifiedBy: `moderator ${d.moderator}` });
      if (c.kind === 'NOTE') effects.push({ kind: 'ADD_NOTE', contributionId: c.id });
      return { next, effects };
    }
    case 'REJECT': {
      if (!OPEN_FOR_DECISION.includes(status) && status !== 'LIVE') throw new ContributionStateError(c.id, status, 'rejected');
      const next = touch(c, now, { status: 'REJECTED', moderation, feedback: `Not approved: ${d.reason}` });
      const effects: FacilityEffect[] = reportsMovedOrClosed(c) && c.photo?.reported_entrance_id ? [{ kind: 'CLEAR_ENTRANCE_REVIEW', entranceId: c.photo.reported_entrance_id }] : [];
      return { next, effects };
    }
    case 'EDIT_LABELS': {
      if (![...OPEN_FOR_DECISION, 'APPROVED', 'NEEDS_REVIEW'].includes(status)) throw new ContributionStateError(c.id, status, 'relabelled');
      checkLabels(c, d.labels);
      return { next: touch(c, now, { photo: c.photo ? { ...c.photo, labels: d.labels } : null, moderation }), effects: [] };
    }
    case 'UPHOLD': {
      if (status !== 'NEEDS_REVIEW') throw new ContributionStateError(c.id, status, 'upheld');
      const effects: FacilityEffect[] = c.photo?.entrance_id ? [{ kind: 'CLEAR_ENTRANCE_REVIEW', entranceId: c.photo.entrance_id }, { kind: 'CONFIRM_ENTRANCE', entranceId: c.photo.entrance_id }] : [];
      return { next: touch(c, now, { status: 'APPROVED', moderation, dispute_reason: null, last_confirmed_at: at }), effects };
    }
    case 'RETIRE': {
      if (!['APPROVED', 'NEEDS_REVIEW', 'OPEN_FOR_VALIDATION', 'PENDING_MODERATION'].includes(status)) throw new ContributionStateError(c.id, status, 'retired');
      const effects: FacilityEffect[] = c.photo?.entrance_id ? [{ kind: 'RETIRE_ENTRANCE', entranceId: c.photo.entrance_id }] : [];
      return { next: touch(c, now, { status: 'RETIRED', moderation, feedback: `Retired: ${d.reason}` }), effects };
    }
  }
}

/** The facility entrance a verified pin becomes. */
export function entranceFromContribution(c: Contribution, via: string, now: Date): TruckEntrance {
  if (!c.photo?.pin || !c.photo.entrance_street) throw new Error(`contribution ${c.id} has no entrance pin`);
  const at = now.toISOString();
  return {
    id: `drv-${c.id}`,
    coords: c.photo.pin,
    street: c.photo.entrance_street,
    is_primary: false,
    verified_by: via,
    verified_at: at,
    source: 'DRIVER_VERIFIED',
    notes: null,
    last_confirmed_at: at,
    review: null,
    contribution_id: c.id,
    decayed_at: null,
  };
}

// ---- entrances ------------------------------------------------------------------------------

/** One primary: a verified entrance outranks an unverified primary; else keep the current one. */
export function withPrimary(entrances: TruckEntrance[], preferId: string | null = null): TruckEntrance[] {
  if (entrances.length === 0) return entrances;
  const current = entrances.find((e) => e.is_primary) ?? null;
  const preferred = preferId ? (entrances.find((e) => e.id === preferId) ?? null) : null;
  let primary: TruckEntrance;
  if (preferred && isVerifiedEntrance(preferred) && !(current && current.id !== preferred.id && isVerifiedEntrance(current))) primary = preferred;
  else if (current) primary = current;
  else primary = entrances.find(isVerifiedEntrance) ?? entrances[0]!;
  return entrances.map((e) => ({ ...e, is_primary: e.id === primary.id }));
}

export function flagEntrance(e: TruckEntrance, reason: 'REPORTED_MOVED_OR_CLOSED' | 'REPORTED_WRONG', raisedBy: { kind: 'CONTRIBUTION' | 'VALIDATION'; id: string }, now: Date): TruckEntrance {
  // The first report stands; later ones are recorded on their own contributions / validations.
  if (e.review) return e;
  return { ...e, review: { state: 'NEEDS_REVIEW', reason, reported_at: now.toISOString(), raised_by: raisedBy } };
}

export const clearReview = (e: TruckEntrance): TruckEntrance => ({ ...e, review: null });
export const confirmEntrance = (e: TruckEntrance, now: Date): TruckEntrance => ({ ...e, last_confirmed_at: now.toISOString() });

/**
 * 12-month decay: a DRIVER_VERIFIED entrance nobody has confirmed (driver or moderator) for
 * `decayAfterDays` goes back to UNVERIFIED — not a navigation target until re-verified.
 * Official (directory) entrances follow the directory's own verification process instead.
 */
export function isDecayed(e: TruckEntrance, now: Date, decayAfterDays: number): boolean {
  if (e.source !== 'DRIVER_VERIFIED') return false;
  const last = e.last_confirmed_at ?? e.verified_at;
  return last !== null && now.getTime() - Date.parse(last) >= decayAfterDays * 86_400_000;
}

export function decayEntrance(e: TruckEntrance, now: Date): TruckEntrance {
  return { ...e, source: 'UNVERIFIED', decayed_at: now.toISOString() };
}

/** Re-verify a decayed driver entrance (fresh confirmations, or a moderator). */
export function reverifyEntrance(e: TruckEntrance, via: string, now: Date): TruckEntrance {
  const at = now.toISOString();
  return { ...e, source: 'DRIVER_VERIFIED', verified_by: via, verified_at: at, last_confirmed_at: at, decayed_at: null, review: null };
}

/** After decay the pin's contribution opens again for confirmation (a new round). */
export function reopenForValidation(c: Contribution, now: Date): Contribution {
  return touch(c, now, {
    status: 'OPEN_FOR_VALIDATION',
    confirmations: 0,
    disputes: 0,
    dispute_reason: null,
    verified_via: null,
    round_started_at: now.toISOString(),
    feedback: 'No one has confirmed this entrance for a year, so it is unverified again until drivers re-confirm it.',
  });
}

export function facilityEntrance(f: Facility, id: string): TruckEntrance | null {
  return f.truck_entrances.find((e) => e.id === id) ?? null;
}
