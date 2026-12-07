import type { DriverContext, FacilityKind } from '@drayvision/shared';

/**
 * The driver context of the planning map (Phase 12), from the facility the driver is planning to
 * go to: a port terminal is a port move, a fuel facility a fuel stop, any other facility a
 * facility visit. Nothing previewed → no context → no sponsored pins at all. The server decides
 * which advertiser categories a context allows; the app never picks categories itself.
 */
export function planningContext(kind: FacilityKind | null | undefined): DriverContext | null {
  if (!kind) return null;
  if (kind === 'PORT_TERMINAL') return 'PORT_MOVE';
  if (kind === 'FUEL') return 'FUEL_STOP';
  return 'FACILITY_VIEW';
}
