import { randomUUID } from 'node:crypto';
import {
  CONDITION_KIND_TEXT,
  ContributionSchema,
  haversineM,
  navigationTarget,
  primaryEntrance,
  type Contribution,
  type ContributionStatus,
  type Contributor,
  type DriverPhoto,
  type DriverPhotos,
  type EntranceDispute,
  type Facility,
  type FacilityCondition,
  type LngLat,
  type MaintenanceReport,
  type ModerationLogEntry,
  type OperatorFlag,
  type PhotoChecks,
  type PhotoPolicy,
  type PublicContribution,
  type QueueItem,
  type TruckEntrance,
  type Validation,
  type ValidationTarget,
} from '@drayvision/shared';
import type { z } from 'zod';
import type {
  ConditionReportCreateSchema,
  ContributorDecisionSchema,
  EntranceDecisionSchema,
  NoteContributionCreateSchema,
  OperatorFlagCreateSchema,
  OperatorFlagDecisionSchema,
  PhotoContributionCreateSchema,
  ValidationCreateSchema,
} from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';
import type { Repository } from '../db/repo.js';
import { HttpError, NotFoundError } from '../errors.js';
import { decideUse } from '../rights/registry.js';
import type { ImageStore } from './images.js';
import {
  applyDecision,
  applyValidation,
  clearReview,
  confirmEntrance,
  ContributionStateError,
  decayEntrance,
  effectiveStatus,
  entranceFromContribution,
  facilityEntrance,
  flagEntrance,
  isDecayed,
  newConditionReport,
  newNoteContribution,
  newPhotoContribution,
  reopenForValidation,
  reportsMovedOrClosed,
  reverifyEntrance,
  withEffectiveStatus,
  withPrimary,
  type Decision,
  type FacilityEffect,
} from './model.js';
import { RedactionUnavailableError, type PhotoPipeline } from './pipeline.js';
import type { ContributionStore } from './store.js';
import type { NoPhotoZones } from './zones.js';

export const DRIVER_CONTRIBUTIONS_RIGHTS_ID = 'driver-contributions';
export const DRIVER_PHOTO_ATTRIBUTION = 'Photo by a DrayVision driver';
const PUBLIC_PHOTO: readonly ContributionStatus[] = ['APPROVED', 'NEEDS_REVIEW'];

type PhotoInput = z.output<typeof PhotoContributionCreateSchema>;
type NoteInput = z.output<typeof NoteContributionCreateSchema>;
type ConditionInput = z.output<typeof ConditionReportCreateSchema>;
type ValidationInput = z.output<typeof ValidationCreateSchema>;
type EntranceDecision = z.output<typeof EntranceDecisionSchema>;
type ContributorDecision = z.output<typeof ContributorDecisionSchema>;
type FlagInput = z.output<typeof OperatorFlagCreateSchema>;
type FlagDecision = z.output<typeof OperatorFlagDecisionSchema>;

export interface ContributionDeps {
  config: AppConfig;
  repo: Repository;
  store: ContributionStore;
  images: ImageStore;
  pipeline: PhotoPipeline;
  zones: NoPhotoZones;
  now: () => Date;
}

export type { MaintenanceReport, QueueItem };

const dayStart = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Where a facility is: its entrances and its address point (for the no-photo zone check). */
const facilityPoints = (f: Facility): LngLat[] => [...f.truck_entrances.map((e) => e.coords), ...(f.address_location ? [f.address_location] : [])];

/**
 * Driver-contributed facility intelligence (Phase 10): submissions, the photo pipeline, driver
 * validations, moderation (with its log), operator disputes, entrance decay, and what the
 * Phase 9 preview shows from it all.
 */
export class ContributionService {
  constructor(private readonly d: ContributionDeps) {}

  private get cfg(): AppConfig['contributions'] {
    return this.d.config.contributions;
  }

  get store(): ContributionStore {
    return this.d.store;
  }
  get zones(): NoPhotoZones {
    return this.d.zones;
  }
  /** False until a face / plate detector is configured: photo uploads are refused (fail closed). */
  get photosEnabled(): boolean {
    return this.d.pipeline.enabled;
  }

  /** Rights before collection and display: pilot / prod refuse until the contributor licence is in our terms. */
  rights(): { allowed: boolean; reason: string } {
    const r = decideUse(DRIVER_CONTRIBUTIONS_RIGHTS_ID, 0, this.d.config.rights.allowUnverified);
    return { allowed: r.allowed, reason: r.reason };
  }

  private requireRights(): void {
    const r = this.rights();
    if (!r.allowed) throw new HttpError(451, 'RIGHTS_DENIED', 'Driver contributions are switched off until the contributor licence is in DrayVision’s terms of service.');
  }

  private async facility(id: string): Promise<Facility> {
    const f = await this.d.repo.facility(id);
    if (!f) throw new NotFoundError(`Facility ${id} not found`);
    return f;
  }

  async contributor(accountId: string): Promise<Contributor> {
    return this.d.store.contributor(accountId);
  }

  private async requireActive(accountId: string): Promise<Contributor> {
    const c = await this.d.store.contributor(accountId);
    if (c.state === 'SUSPENDED') throw new HttpError(403, 'CONTRIBUTOR_SUSPENDED', 'This account can’t contribute right now. Contact support if you think that’s a mistake.');
    return c;
  }

  private async limit(accountId: string, kind: Contribution['kind'], max: number, what: string): Promise<void> {
    if ((await this.d.store.countSince(accountId, kind, dayStart(this.d.now()))) >= max) {
      throw new HttpError(429, 'RATE_LIMITED', `You’ve added ${max} ${what} today — thank you. Try again tomorrow.`);
    }
  }

  private async logEntry(e: Omit<ModerationLogEntry, 'id' | 'at'>): Promise<void> {
    await this.d.store.log({ id: randomUUID(), at: this.d.now().toISOString(), ...e });
  }

  // ---- photo policy -------------------------------------------------------------------------

  /** May a photo be taken here? (Asked by the app before it opens the camera; enforced again on upload.) */
  async photoPolicy(facilityId: string | null, device: LngLat | null): Promise<PhotoPolicy> {
    const points: LngLat[] = device ? [device] : [];
    if (facilityId) points.push(...facilityPoints(await this.facility(facilityId)));
    return this.d.zones.policy(points);
  }

  private refuseIfProhibited(points: ReadonlyArray<LngLat | null | undefined>): void {
    const p = this.d.zones.policy(points);
    if (!p.allowed) throw new HttpError(403, 'PHOTO_PROHIBITED_LOCATION', p.message);
  }

  // ---- submissions --------------------------------------------------------------------------

  async submitPhoto(accountId: string, input: PhotoInput, device: LngLat | null): Promise<Contribution> {
    this.requireRights();
    const who = await this.requireActive(accountId);
    const established = who.state === 'ESTABLISHED';
    const p = this.cfg.perAccountPerDay;
    await this.limit(accountId, 'PHOTO', established ? p.photos : p.newAccountPhotos, 'photos');
    const facility = await this.facility(input.facility_id);
    // Fail closed before touching the bytes: no detector → no photos.
    if (!this.d.pipeline.enabled) throw new RedactionUnavailableError();
    // Prohibited places are refused before processing; nothing is kept.
    this.refuseIfProhibited([input.pin, device, ...facilityPoints(facility)]);

    let reportedEntranceId: string | null = null;
    if (input.labels.includes('ENTRANCE_MOVED_CLOSED')) {
      reportedEntranceId = input.entrance_id ?? navigationTarget(facility).entrance_id ?? primaryEntrance(facility)?.id ?? null;
      if (!reportedEntranceId || !facilityEntrance(facility, reportedEntranceId)) {
        throw new HttpError(422, 'BAD_REQUEST', 'Which entrance moved or closed? This facility has no entrance on file with that id.');
      }
    }

    const bytes = Buffer.from(input.image_base64, 'base64');
    if (bytes.length === 0) throw new HttpError(422, 'UNSUPPORTED_IMAGE', 'The photo was empty.');
    const processed = await this.d.pipeline.process(bytes);
    // The EXIF location can reveal a prohibited place the pin didn't.
    this.refuseIfProhibited([processed.exif.gps]);

    const now = this.d.now();
    const id = randomUUID();
    const checks = this.checks(input, facility, processed.exif, now);
    const capturedAt =
      checks.captured_at_source === 'EXIF' ? processed.exif.capturedAt!.toISOString() : checks.captured_at_source === 'DEVICE' ? input.captured_at! : now.toISOString();

    await this.d.images.put(`public/${id}.jpg`, processed.publicCopy.bytes);
    // The unblurred original: deleted now, unless a documented moderation need keeps it (with a deletion date).
    const retain = this.cfg.originals.retain;
    if (retain) await this.d.images.put(`originals/${id}`, processed.original);
    const original = retain
      ? { retained: true, delete_by: new Date(now.getTime() + this.cfg.originals.maxDays * 86_400_000).toISOString(), deleted_at: null }
      : { retained: false, delete_by: null, deleted_at: now.toISOString() };

    const c = newPhotoContribution({
      id,
      accountId,
      input,
      established,
      reportedEntranceId,
      now,
      processed: {
        imagePath: `/contributions/${id}/photo`,
        width: processed.publicCopy.width,
        height: processed.publicCopy.height,
        capturedAt,
        checks,
        redaction: {
          detector: processed.detector,
          faces: processed.regions.filter((r) => r.kind === 'FACE').length,
          plates: processed.regions.filter((r) => r.kind === 'PLATE').length,
          processed_at: now.toISOString(),
        },
        original,
      },
    });
    await this.d.store.create(c);
    // A single moved / closed report flags the entrance for review at once.
    if (reportedEntranceId) {
      await this.applyEffects(c, [{ kind: 'FLAG_ENTRANCE', entranceId: reportedEntranceId, reason: 'REPORTED_MOVED_OR_CLOSED', raisedBy: { kind: 'CONTRIBUTION', id: c.id } }]);
    }
    return c;
  }

  /** EXIF facts → checks for moderators. Raw EXIF location is never stored: only distances. */
  private checks(input: PhotoInput, facility: Facility, exif: { capturedAt: Date | null; gps: LngLat | null }, now: Date): PhotoChecks {
    const flags: PhotoChecks['flags'] = [];
    const source: PhotoChecks['captured_at_source'] = exif.capturedAt ? 'EXIF' : input.captured_at ? 'DEVICE' : 'UPLOAD_TIME';
    const captured = exif.capturedAt ?? (input.captured_at ? new Date(input.captured_at) : null);
    if (!captured) flags.push('NO_CAPTURE_TIME');
    else {
      if (captured.getTime() > now.getTime() + 10 * 60_000) flags.push('CAPTURE_TIME_IN_FUTURE');
      if (now.getTime() - captured.getTime() > this.cfg.photo.oldCaptureDays * 86_400_000) flags.push('CAPTURE_OLD');
    }
    let distance: number | null = null;
    if (exif.gps) {
      const ref = input.pin ?? null;
      if (ref) {
        distance = haversineM(exif.gps, ref);
        if (distance > this.cfg.photo.exifMaxDistanceM) flags.push('EXIF_FAR_FROM_PIN');
      } else {
        const pts = facilityPoints(facility);
        if (pts.length > 0) {
          distance = Math.min(...pts.map((p) => haversineM(exif.gps!, p)));
          if (distance > this.cfg.photo.exifMaxDistanceM) flags.push('EXIF_FAR_FROM_FACILITY');
        }
      }
    }
    return { captured_at_source: source, exif_gps_present: exif.gps !== null, exif_distance_m: distance === null ? null : Math.round(distance), flags };
  }

  async submitNote(accountId: string, input: NoteInput): Promise<Contribution> {
    this.requireRights();
    await this.requireActive(accountId);
    await this.limit(accountId, 'NOTE', this.cfg.perAccountPerDay.notes, 'notes');
    await this.facility(input.facility_id);
    const c = newNoteContribution({ id: randomUUID(), accountId, input, now: this.d.now() });
    await this.d.store.create(c);
    return c;
  }

  async reportCondition(accountId: string, facilityId: string, input: ConditionInput): Promise<Contribution> {
    this.requireRights();
    await this.requireActive(accountId);
    await this.limit(accountId, 'CONDITION', this.cfg.perAccountPerDay.conditions, 'condition reports');
    await this.facility(facilityId);
    const c = newConditionReport({ id: randomUUID(), accountId, facilityId, input, ttlSeconds: this.cfg.conditionTtlSeconds, now: this.d.now() });
    await this.d.store.create(c);
    return c;
  }

  /** The contributor's own records. Moderator identities stay internal: the outcome and its reason are in `feedback`. */
  async mine(accountId: string): Promise<Contribution[]> {
    const now = this.d.now();
    return (await this.d.store.byAccount(accountId)).map((c) => ({ ...withEffectiveStatus(c, now), moderation: [] }));
  }

  // ---- validations --------------------------------------------------------------------------

  private async requireValidator(accountId: string): Promise<void> {
    this.requireRights();
    const who = await this.requireActive(accountId);
    if (who.state !== 'ESTABLISHED') {
      throw new HttpError(403, 'CONTRIBUTOR_NOT_ESTABLISHED', 'You can confirm entrances once a moderator has approved one of your contributions.');
    }
    if ((await this.d.store.validationsSince(accountId, dayStart(this.d.now()))) >= this.cfg.perAccountPerDay.validations) {
      throw new HttpError(429, 'RATE_LIMITED', 'That’s plenty of confirmations for today — thank you.');
    }
  }

  /** One validation per account per target per round; a verified entrance may be re-confirmed after revalidateAfterDays. */
  private async checkRepeat(accountId: string, target: ValidationTarget, since: string, reconfirming: boolean): Promise<Validation[]> {
    const all = await this.d.store.validationsFor(target);
    const mine = all.filter((v) => v.account_id === accountId && v.created_at >= since);
    const last = mine.at(-1);
    if (last) {
      const ageDays = (this.d.now().getTime() - Date.parse(last.created_at)) / 86_400_000;
      if (!reconfirming || ageDays < this.cfg.revalidateAfterDays) {
        throw new HttpError(409, 'VALIDATION_NOT_ALLOWED', reconfirming ? `You confirmed this recently — you can confirm it again after ${this.cfg.revalidateAfterDays} days.` : 'You’ve already given your answer on this one.');
      }
    }
    return all;
  }

  async validateContribution(accountId: string, contributionId: string, input: ValidationInput): Promise<Contribution> {
    await this.requireValidator(accountId);
    const c = await this.d.store.get(contributionId);
    if (!c) throw new NotFoundError(`Contribution ${contributionId} not found`);
    if (c.account_id === accountId) throw new HttpError(403, 'VALIDATION_NOT_ALLOWED', 'You can’t confirm your own contribution — another driver has to.');
    const target: ValidationTarget = { kind: 'CONTRIBUTION', id: c.id };
    const prior = await this.checkRepeat(accountId, target, c.round_started_at, c.status === 'APPROVED' && input.verdict === 'ENTRANCE_CORRECT');
    // Check the transition before recording anything (throws on a closed contribution).
    const now = this.d.now();
    const confirmers = new Set(prior.filter((v) => v.verdict === 'ENTRANCE_CORRECT' && v.created_at >= c.round_started_at && v.account_id !== c.account_id).map((v) => v.account_id));
    if (input.verdict === 'ENTRANCE_CORRECT') confirmers.add(accountId);
    applyValidation(c, input.verdict, { confirmers: confirmers.size, threshold: this.cfg.confirmationsToVerify, now });

    const v: Validation = { id: randomUUID(), account_id: accountId, target, verdict: input.verdict, note: input.note, created_at: now.toISOString() };
    await this.d.store.addValidation(v);
    let effects: FacilityEffect[] = [];
    const next = await this.d.store.update(c.id, (cur) => {
      const r = applyValidation(cur, input.verdict, { confirmers: confirmers.size, threshold: this.cfg.confirmationsToVerify, now });
      effects = r.effects;
      return r.next;
    });
    return this.applyEffects(next, effects);
  }

  /** Confirm / dispute a facility entrance directly (directory entrances have no contribution). */
  async validateEntrance(accountId: string, facilityId: string, entranceId: string, input: ValidationInput): Promise<{ facility: Facility; validation: Validation }> {
    await this.requireValidator(accountId);
    const facility = await this.facility(facilityId);
    const entrance = facilityEntrance(facility, entranceId);
    if (!entrance) throw new NotFoundError(`Entrance ${entranceId} not found at ${facilityId}`);
    if (input.verdict === 'PHOTO_OUTDATED') throw new HttpError(422, 'BAD_REQUEST', 'PHOTO_OUTDATED is for photos; for an entrance say ENTRANCE_CORRECT or ENTRANCE_WRONG.');
    if (entrance.contribution_id) {
      const c = await this.validateContribution(accountId, entrance.contribution_id, input);
      const f = await this.facility(facilityId);
      const vs = await this.d.store.validationsFor({ kind: 'CONTRIBUTION', id: c.id });
      return { facility: f, validation: vs.at(-1)! };
    }
    const target: ValidationTarget = { kind: 'ENTRANCE', facility_id: facilityId, entrance_id: entranceId };
    await this.checkRepeat(accountId, target, '', input.verdict === 'ENTRANCE_CORRECT');
    const now = this.d.now();
    const v: Validation = { id: randomUUID(), account_id: accountId, target, verdict: input.verdict, note: input.note, created_at: now.toISOString() };
    await this.d.store.addValidation(v);
    let updated: Facility;
    if (input.verdict === 'ENTRANCE_WRONG') {
      updated = await this.d.repo.updateEntrances(facilityId, (es) => es.map((e) => (e.id === entranceId ? flagEntrance(e, 'REPORTED_WRONG', { kind: 'VALIDATION', id: v.id }, now) : e)));
    } else {
      // A confirmation of a disputed entrance is evidence for the reviewer; it doesn't clear the dispute.
      updated = entrance.review ? facility : await this.d.repo.updateEntrances(facilityId, (es) => es.map((e) => (e.id === entranceId ? confirmEntrance(e, now) : e)));
    }
    return { facility: updated, validation: v };
  }

  // ---- moderation ---------------------------------------------------------------------------

  async decide(contributionId: string, decision: Decision): Promise<Contribution> {
    const c = await this.d.store.get(contributionId);
    if (!c) throw new NotFoundError(`Contribution ${contributionId} not found`);
    const now = this.d.now();
    let effects: FacilityEffect[] = [];
    const next = await this.d.store.update(c.id, (cur) => {
      const r = applyDecision(cur, decision, now);
      effects = r.effects;
      return r.next;
    });
    await this.logEntry({ actor: decision.moderator, action: `CONTRIBUTION_${decision.decision}`, subject: { kind: 'CONTRIBUTION', id: c.id }, facility_id: c.facility_id, reason: decision.reason });
    // A moderator approving a NEW account's contribution opens the validation path for it.
    if (decision.decision === 'APPROVE') {
      const who = await this.d.store.contributor(c.account_id);
      if (who.state === 'NEW') {
        await this.d.store.setContributor({ account_id: c.account_id, state: 'ESTABLISHED', changed_by: decision.moderator, changed_at: now.toISOString(), reason: `First approved contribution (${c.id})` });
        await this.logEntry({ actor: decision.moderator, action: 'CONTRIBUTOR_ESTABLISHED', subject: { kind: 'CONTRIBUTOR', id: c.account_id }, facility_id: null, reason: `First approved contribution (${c.id})` });
      }
    }
    return this.applyEffects(next, effects, decision.moderator);
  }

  /** A disputed entrance: UPHOLD (the dispute was wrong) or RETIRE (it moved / closed / was wrong). */
  async decideEntrance(facilityId: string, entranceId: string, decision: EntranceDecision): Promise<Facility> {
    const facility = await this.facility(facilityId);
    const entrance = facilityEntrance(facility, entranceId);
    if (!entrance) throw new NotFoundError(`Entrance ${entranceId} not found at ${facilityId}`);
    if (decision.decision === 'UPHOLD' && !entrance.review) throw new HttpError(409, 'CONTRIBUTION_STATE_CONFLICT', 'That entrance has no open dispute.');
    const now = this.d.now();
    const related = (await this.d.store.byFacility(facilityId)).filter(
      (c) => (reportsMovedOrClosed(c) && c.photo?.reported_entrance_id === entranceId && c.status === 'PENDING_MODERATION') || (c.photo?.entrance_id === entranceId && c.status === 'NEEDS_REVIEW'),
    );
    await this.logEntry({ actor: decision.moderator, action: `ENTRANCE_${decision.decision}`, subject: { kind: 'ENTRANCE', id: `${facilityId}/${entranceId}` }, facility_id: facilityId, reason: decision.reason });

    const m = { moderator: decision.moderator, reason: decision.reason };
    if (decision.decision === 'UPHOLD') {
      await this.d.repo.updateEntrances(facilityId, (es) => es.map((e) => (e.id === entranceId ? confirmEntrance(clearReview(e), now) : e)));
      // Moved / closed reports about it were wrong; an entrance contribution under dispute stands.
      for (const c of related) await this.decideIfOpen(c.id, reportsMovedOrClosed(c) ? { decision: 'REJECT', ...m } : { decision: 'UPHOLD', ...m });
      return this.facility(facilityId);
    }
    // Retiring also withdraws the entrance's own contribution (a driver pin).
    await this.retireEntrance(facilityId, entranceId, decision.moderator, decision.reason);
    // Reports that said it moved / closed were right. One that pins a new spot waits for its own
    // decision: the new pin needs a moderator's look before it becomes the navigation target.
    for (const c of related) if (reportsMovedOrClosed(c) && !c.photo?.pin) await this.decideIfOpen(c.id, { decision: 'APPROVE', ...m });
    return this.facility(facilityId);
  }

  private async decideIfOpen(id: string, decision: Decision): Promise<void> {
    const c = await this.d.store.get(id);
    const status = c ? effectiveStatus(c, this.d.now()) : null;
    const open: Record<Decision['decision'], readonly ContributionStatus[]> = {
      APPROVE: ['PENDING_MODERATION', 'OPEN_FOR_VALIDATION'],
      REJECT: ['PENDING_MODERATION', 'OPEN_FOR_VALIDATION', 'LIVE'],
      EDIT_LABELS: [],
      UPHOLD: ['NEEDS_REVIEW'],
      RETIRE: ['APPROVED', 'NEEDS_REVIEW', 'OPEN_FOR_VALIDATION', 'PENDING_MODERATION'],
    };
    if (status && open[decision.decision].includes(status)) await this.decide(id, decision);
  }

  async setContributorState(accountId: string, d: ContributorDecision): Promise<Contributor> {
    const next: Contributor = { account_id: accountId, state: d.state, changed_by: d.moderator, changed_at: this.d.now().toISOString(), reason: d.reason };
    await this.d.store.setContributor(next);
    await this.logEntry({ actor: d.moderator, action: `CONTRIBUTOR_${d.state}`, subject: { kind: 'CONTRIBUTOR', id: accountId }, facility_id: null, reason: d.reason });
    return next;
  }

  /** Take an entrance out of navigation for good; its own contribution (a driver pin) is retired with it. */
  private async retireEntrance(facilityId: string, entranceId: string, actor: string, reason: string): Promise<void> {
    const f = await this.d.repo.facility(facilityId);
    const entrance = f ? facilityEntrance(f, entranceId) : null;
    if (!entrance) return;
    await this.d.repo.updateEntrances(facilityId, (es) => withPrimary(es.filter((e) => e.id !== entranceId)));
    await this.logEntry({ actor, action: 'ENTRANCE_RETIRED', subject: { kind: 'ENTRANCE', id: `${facilityId}/${entranceId}` }, facility_id: facilityId, reason });
    if (entrance.contribution_id) {
      const own = await this.d.store.get(entrance.contribution_id);
      if (own && ['APPROVED', 'NEEDS_REVIEW', 'OPEN_FOR_VALIDATION'].includes(own.status)) {
        await this.d.store.update(own.id, (cur) => applyDecision(cur, { decision: 'RETIRE', moderator: actor, reason }, this.d.now()).next);
        await this.logEntry({ actor, action: 'CONTRIBUTION_RETIRE', subject: { kind: 'CONTRIBUTION', id: own.id }, facility_id: facilityId, reason });
      }
    }
  }

  /** Is another dispute still open for this entrance (so clearing one must not clear the flag)? */
  private async otherOpenDispute(facilityId: string, entranceId: string, exceptId: string): Promise<Contribution | null> {
    const open = await this.d.store.byFacility(facilityId, ['PENDING_MODERATION', 'NEEDS_REVIEW']);
    return (
      open.find(
        (c) =>
          c.id !== exceptId &&
          ((reportsMovedOrClosed(c) && c.photo?.reported_entrance_id === entranceId && c.status === 'PENDING_MODERATION') ||
            (c.photo?.entrance_id === entranceId && c.status === 'NEEDS_REVIEW' && c.dispute_reason === 'ENTRANCE_WRONG')),
      ) ?? null
    );
  }

  /** Apply a contribution's facility effects. Returns the (possibly updated) contribution. */
  private async applyEffects(c: Contribution, effects: FacilityEffect[], actor = 'system'): Promise<Contribution> {
    const now = this.d.now();
    let current = c;
    for (const e of effects) {
      switch (e.kind) {
        case 'VERIFY_ENTRANCE': {
          const existing = current.photo?.entrance_id ?? null;
          const f = await this.d.repo.facility(current.facility_id);
          if (existing && f && facilityEntrance(f, existing)) {
            await this.d.repo.updateEntrances(current.facility_id, (es) => withPrimary(es.map((x) => (x.id === existing ? reverifyEntrance(x, e.verifiedBy, now) : x)), existing));
          } else {
            const entrance = entranceFromContribution(current, e.verifiedBy, now);
            await this.d.repo.updateEntrances(current.facility_id, (es) => withPrimary([...es.filter((x) => x.id !== entrance.id), entrance], entrance.id));
            current = await this.d.store.update(current.id, (cur) => ContributionSchema.parse({ ...cur, photo: cur.photo ? { ...cur.photo, entrance_id: entrance.id } : null }));
          }
          await this.logEntry({ actor, action: 'ENTRANCE_VERIFIED', subject: { kind: 'ENTRANCE', id: `${current.facility_id}/${current.photo?.entrance_id ?? ''}` }, facility_id: current.facility_id, reason: e.verifiedBy });
          break;
        }
        case 'CONFIRM_ENTRANCE':
          await this.d.repo.updateEntrances(current.facility_id, (es) => es.map((x) => (x.id === e.entranceId ? confirmEntrance(x, now) : x)));
          break;
        case 'FLAG_ENTRANCE':
          await this.d.repo.updateEntrances(current.facility_id, (es) => es.map((x) => (x.id === e.entranceId ? flagEntrance(x, e.reason, e.raisedBy, now) : x)));
          break;
        case 'CLEAR_ENTRANCE_REVIEW': {
          const other = await this.otherOpenDispute(current.facility_id, e.entranceId, current.id);
          await this.d.repo.updateEntrances(current.facility_id, (es) =>
            es.map((x) => {
              if (x.id !== e.entranceId) return x;
              const cleared = clearReview(x);
              return other
                ? flagEntrance(cleared, reportsMovedOrClosed(other) ? 'REPORTED_MOVED_OR_CLOSED' : 'REPORTED_WRONG', { kind: 'CONTRIBUTION', id: other.id }, new Date(other.updated_at))
                : cleared;
            }),
          );
          break;
        }
        case 'RETIRE_ENTRANCE':
          await this.retireEntrance(current.facility_id, e.entranceId, actor, `Contribution ${current.id}`);
          break;
        case 'ADD_NOTE': {
          const n = current.note;
          if (!n) break;
          const parts = [
            n.hours_observed ? `Hours observed: ${n.hours_observed}` : null,
            n.check_in_procedure ? `Check-in: ${n.check_in_procedure}` : null,
            n.staging_wait ? `Staging / wait: ${n.staging_wait}` : null,
            n.free_text,
          ].filter((x): x is string => !!x);
          await this.d.repo.addNote(current.facility_id, { text: parts.join(' · '), source: 'DRIVER_VERIFIED', created_at: current.captured_at });
          break;
        }
      }
    }
    return current;
  }

  // ---- operator disputes --------------------------------------------------------------------

  async flag(facilityId: string, input: FlagInput): Promise<OperatorFlag> {
    await this.facility(facilityId);
    if (input.contribution_id) {
      const c = await this.d.store.get(input.contribution_id);
      if (!c || c.facility_id !== facilityId) throw new NotFoundError(`Contribution ${input.contribution_id} not found at ${facilityId}`);
    }
    if ((await this.d.store.countFlagsSince(facilityId, dayStart(this.d.now()))) >= this.cfg.operatorFlagsPerFacilityPerDay) {
      throw new HttpError(429, 'RATE_LIMITED', 'We’ve received many requests about this facility today; please try again tomorrow or contact us directly.');
    }
    const f: OperatorFlag = {
      id: randomUUID(),
      facility_id: facilityId,
      organization: input.organization,
      contact: input.contact,
      contribution_id: input.contribution_id,
      reason: input.reason,
      details: input.details,
      status: 'OPEN',
      decision: null,
      created_at: this.d.now().toISOString(),
    };
    await this.d.store.addFlag(f);
    return f;
  }

  /** UPHOLD takes the contribution down (retire / reject); DISMISS leaves it. Logged either way. */
  async decideFlag(id: string, d: FlagDecision): Promise<OperatorFlag> {
    const flag = await this.d.store.getFlag(id);
    if (!flag) throw new NotFoundError(`Operator flag ${id} not found`);
    if (flag.status !== 'OPEN') throw new HttpError(409, 'CONTRIBUTION_STATE_CONFLICT', `Flag ${id} was already decided (${flag.status}).`);
    const now = this.d.now();
    if (d.decision === 'UPHOLD' && flag.contribution_id) {
      const c = await this.d.store.get(flag.contribution_id);
      if (c) {
        const status = effectiveStatus(c, now);
        const reason = `Facility operator request upheld: ${d.reason}`;
        if (['APPROVED', 'NEEDS_REVIEW'].includes(status)) await this.decide(c.id, { decision: 'RETIRE', moderator: d.moderator, reason });
        else if (['PENDING_MODERATION', 'OPEN_FOR_VALIDATION', 'LIVE'].includes(status)) await this.decide(c.id, { decision: 'REJECT', moderator: d.moderator, reason });
      }
    }
    const next = await this.d.store.updateFlag(id, (f) => ({ ...f, status: d.decision === 'UPHOLD' ? 'UPHELD' : 'DISMISSED', decision: { moderator: d.moderator, reason: d.reason, decided_at: now.toISOString() } }));
    await this.logEntry({ actor: d.moderator, action: `OPERATOR_FLAG_${d.decision}`, subject: { kind: 'OPERATOR_FLAG', id }, facility_id: flag.facility_id, reason: d.reason });
    return next;
  }

  // ---- queue, log, maintenance --------------------------------------------------------------

  async queue(): Promise<QueueItem[]> {
    const now = this.d.now().getTime();
    const sla = this.cfg.moderationSlaHours * 3600;
    const age = (iso: string) => Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
    const items: QueueItem[] = [];
    for (const f of await this.d.repo.facilities(null)) {
      for (const e of f.truck_entrances.filter((x) => x.review)) {
        const w = age(e.review!.reported_at);
        items.push({ priority: 'ENTRANCE_DISPUTE', waiting_s: w, overdue: w > sla, facility_id: f.id, contribution: null, entrance: e, operator_flag: null });
      }
    }
    for (const c of await this.d.store.byStatus(['NEEDS_REVIEW', 'PENDING_MODERATION', 'OPEN_FOR_VALIDATION'])) {
      const w = age(c.updated_at);
      const priority: QueueItem['priority'] =
        c.status === 'OPEN_FOR_VALIDATION' ? 'OPEN_FOR_VALIDATION' : c.status === 'NEEDS_REVIEW' || c.disputes > 0 || reportsMovedOrClosed(c) ? 'DISPUTED' : 'NEW_CONTRIBUTION';
      items.push({ priority, waiting_s: w, overdue: priority !== 'OPEN_FOR_VALIDATION' && w > sla, facility_id: c.facility_id, contribution: c, entrance: null, operator_flag: null });
    }
    for (const fl of await this.d.store.flags('OPEN')) {
      const w = age(fl.created_at);
      items.push({ priority: 'OPERATOR_FLAG', waiting_s: w, overdue: w > sla, facility_id: fl.facility_id, contribution: null, entrance: null, operator_flag: fl });
    }
    const rank: Record<QueueItem['priority'], number> = { ENTRANCE_DISPUTE: 0, DISPUTED: 1, OPERATOR_FLAG: 2, NEW_CONTRIBUTION: 3, OPEN_FOR_VALIDATION: 4 };
    return items.sort((a, b) => rank[a.priority] - rank[b.priority] || b.waiting_s - a.waiting_s);
  }

  log(filter?: { subjectId?: string; facilityId?: string; limit?: number }): Promise<ModerationLogEntry[]> {
    return this.d.store.logEntries(filter);
  }

  /**
   * Entrance decay (12 months unconfirmed → UNVERIFIED, its pin re-opens for confirmation) and the
   * purge of retained originals past their deletion date. Logged; returns a deletion report.
   */
  async maintenance(): Promise<MaintenanceReport> {
    const now = this.d.now();
    const report: MaintenanceReport = { ran_at: now.toISOString(), decayed_entrances: [], originals_deleted: [] };
    for (const f of await this.d.repo.facilities(null)) {
      const stale = f.truck_entrances.filter((e) => isDecayed(e, now, this.cfg.decayAfterDays));
      if (stale.length === 0) continue;
      const ids = new Set(stale.map((e) => e.id));
      await this.d.repo.updateEntrances(f.id, (es) => withPrimary(es.map((e) => (ids.has(e.id) ? decayEntrance(e, now) : e))));
      for (const e of stale) {
        report.decayed_entrances.push({ facility_id: f.id, entrance_id: e.id, last_confirmed_at: e.last_confirmed_at ?? e.verified_at });
        await this.logEntry({ actor: 'system', action: 'ENTRANCE_DECAYED', subject: { kind: 'ENTRANCE', id: `${f.id}/${e.id}` }, facility_id: f.id, reason: `No confirmation for ${this.cfg.decayAfterDays} days` });
        if (e.contribution_id) {
          const c = await this.d.store.get(e.contribution_id);
          if (c && ['APPROVED', 'NEEDS_REVIEW'].includes(c.status)) await this.d.store.update(c.id, (cur) => reopenForValidation(cur, now));
        }
      }
    }
    for (const c of await this.d.store.originalsDue(now)) {
      await this.d.images.delete(`originals/${c.id}`);
      await this.d.store.update(c.id, (cur) =>
        ContributionSchema.parse({ ...cur, photo: cur.photo ? { ...cur.photo, original: { ...cur.photo.original, deleted_at: now.toISOString() } } : null }),
      );
      report.originals_deleted.push({ contribution_id: c.id, delete_by: c.photo?.original.delete_by ?? null });
      await this.logEntry({ actor: 'system', action: 'ORIGINAL_DELETED', subject: { kind: 'ORIGINAL', id: c.id }, facility_id: c.facility_id, reason: 'Retention period ended' });
    }
    return report;
  }

  // ---- what other drivers see ---------------------------------------------------------------

  /** Verified driver photos for the Phase 9 preview (rights permitting). */
  async facilityPhotos(facilityId: string): Promise<DriverPhotos> {
    if (!this.rights().allowed) return { status: 'NONE_YET', photos: [], message: 'Driver photos aren’t available yet.' };
    const photos: DriverPhoto[] = (await this.d.store.byFacility(facilityId, PUBLIC_PHOTO))
      .filter((c) => c.kind === 'PHOTO' && c.photo && c.verified_via)
      .map((c) => ({
        id: c.id,
        image_path: c.photo!.image_path,
        labels: c.photo!.labels,
        captured_at: c.captured_at,
        captured_at_source: c.photo!.checks.captured_at_source,
        last_confirmed_at: c.last_confirmed_at,
        verified_via: c.verified_via!,
        status: c.status === 'NEEDS_REVIEW' ? 'DISPUTED' : 'VERIFIED',
        dispute:
          c.status === 'NEEDS_REVIEW'
            ? c.dispute_reason === 'PHOTO_OUTDATED'
              ? 'A driver says this photo may be outdated — a reviewer is checking.'
              : 'A driver says this entrance is wrong — a reviewer is checking.'
            : null,
        pin: c.photo!.pin,
        attribution: DRIVER_PHOTO_ATTRIBUTION,
      }));
    return photos.length > 0 ? { status: 'OK', photos, message: null } : { status: 'NONE_YET', photos: [], message: 'No verified driver photos yet.' };
  }

  /** Live driver condition reports (expired ones vanish on their own). Corroborated reports show CONFIRMED. */
  async facilityConditions(facilityId: string): Promise<FacilityCondition[]> {
    if (!this.rights().allowed) return [];
    const now = this.d.now();
    const live = (await this.d.store.byFacility(facilityId, ['LIVE'])).filter((c) => c.condition && effectiveStatus(c, now) === 'LIVE');
    const byKind = new Map<string, Contribution[]>();
    for (const c of live) byKind.set(c.condition!.kind, [...(byKind.get(c.condition!.kind) ?? []), c]);
    return [...byKind.values()].map((reports) => {
      const latest = reports.reduce((a, b) => (a.created_at >= b.created_at ? a : b));
      const accounts = new Set(reports.map((r) => r.account_id)).size;
      const cond = latest.condition!;
      const kind = cond.kind === 'UNUSUAL_WAIT' ? 'WAIT' : cond.kind;
      const waits = reports.map((r) => r.condition!.wait_minutes).filter((w): w is number => w !== null);
      const summary =
        cond.kind === 'UNUSUAL_WAIT' && waits.length > 0
          ? `Unusual wait — about ${Math.round(waits.reduce((a, b) => a + b, 0) / waits.length)} min`
          : CONDITION_KIND_TEXT[cond.kind];
      const expires = reports.map((r) => r.condition!.expires_at).sort().at(-1)!;
      return {
        id: `report:${latest.id}`,
        kind,
        summary: accounts > 1 ? `${summary} (${accounts} drivers)` : summary,
        reported_at: latest.created_at,
        age_s: Math.max(0, Math.round((now.getTime() - Date.parse(latest.created_at)) / 1000)),
        validation: accounts >= this.cfg.conditionCorroborations ? 'CONFIRMED' : 'UNVALIDATED',
        source: 'Driver report',
        expires_at: expires,
      } satisfies FacilityCondition;
    });
  }

  /** Disputed entrances, for Know Before You Go. */
  entranceDisputes(f: Facility): EntranceDispute[] {
    return f.truck_entrances
      .filter((e) => e.review)
      .map((e) => ({
        entrance_id: e.id,
        street: e.street,
        reason: e.review!.reason,
        reported_at: e.review!.reported_at,
        message:
          e.review!.reason === 'REPORTED_MOVED_OR_CLOSED'
            ? `A driver reported that the truck entrance on ${e.street} has moved or closed. A reviewer is checking; it isn’t used for navigation until then.`
            : `A driver reported that the truck entrance on ${e.street} is wrong. A reviewer is checking; it isn’t used for navigation until then.`,
      }));
  }

  /** Pins and photos other drivers can confirm now (ESTABLISHED drivers only; never their own). */
  async openForValidation(accountId: string, facilityId: string): Promise<{ contributions: PublicContribution[]; message: string | null }> {
    this.requireRights();
    const who = await this.requireActive(accountId);
    if (who.state !== 'ESTABLISHED') return { contributions: [], message: 'You can confirm entrances once a moderator has approved one of your contributions.' };
    const items = (await this.d.store.byFacility(facilityId, ['OPEN_FOR_VALIDATION'])).filter((c) => c.account_id !== accountId);
    return {
      contributions: items.map(publicView),
      message: items.length === 0 ? 'Nothing to confirm here right now.' : null,
    };
  }

  /**
   * The public copy's bytes. Approved photos are public; a pin open for validation is visible to
   * ESTABLISHED drivers; the contributor always sees their own; moderators see everything.
   */
  async photo(id: string, viewer: { accountId: string | null; ops: boolean }): Promise<Buffer> {
    const c = await this.d.store.get(id);
    if (!c?.photo) throw new NotFoundError(`Photo ${id} not found`);
    const status = effectiveStatus(c, this.d.now());
    let allowed = viewer.ops || (viewer.accountId !== null && viewer.accountId === c.account_id);
    if (!allowed && PUBLIC_PHOTO.includes(status) && c.verified_via) allowed = this.rights().allowed;
    if (!allowed && status === 'OPEN_FOR_VALIDATION' && viewer.accountId) {
      allowed = this.rights().allowed && (await this.d.store.contributor(viewer.accountId)).state === 'ESTABLISHED';
    }
    if (!allowed) throw new NotFoundError(`Photo ${id} not found`);
    const bytes = await this.d.images.get(`public/${id}.jpg`);
    if (!bytes) throw new NotFoundError(`Photo ${id} not found`);
    return bytes;
  }
}

/**
 * What another driver may see of a contribution: no contributor account, no moderation record, no
 * retention details, no EXIF checks.
 */
export function publicView(c: Contribution): PublicContribution {
  return {
    id: c.id,
    facility_id: c.facility_id,
    kind: c.kind,
    status: c.status,
    labels: c.photo?.labels ?? [],
    image_path: c.photo?.image_path ?? null,
    pin: c.photo?.pin ?? null,
    entrance_street: c.photo?.entrance_street ?? null,
    captured_at: c.captured_at,
    last_confirmed_at: c.last_confirmed_at,
    confirmations: c.confirmations,
  };
}

export { ContributionStateError };
