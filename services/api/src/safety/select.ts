import { formatHeight, type BlockingHazard, type Route, type RouteResponse } from '@drayvision/shared';

/**
 * Phase 5 candidate selection. The engine proposes up to 1 + N candidates (best first); the
 * safety layer has veto power over each:
 *  - REJECTed candidates are never offered — not even "with a warning";
 *  - the first candidate that is not REJECTed becomes routes[0] (an unsafe primary is replaced
 *    by a safe alternate rather than failing the driver);
 *  - if every candidate is REJECTed the outcome is NO_VERIFIED_SAFE_ROUTE, with the hazards
 *    that blocked them listed.
 */
export function selectRoutes(all: Route[], truck: { height_m: number }): Omit<RouteResponse, 'avoided_traffic'> {
  const routes = all.filter((r) => r.safety_result.status !== 'REJECT');
  const rejected = all.filter((r) => r.safety_result.status === 'REJECT');

  const blocking = new Map<string, BlockingHazard>();
  for (const r of rejected) {
    for (const h of r.safety_result.hazards) {
      if (h.verdict !== 'CRITICAL') continue;
      const seen = blocking.get(h.hazard.id);
      if (seen) {
        if (!seen.candidate_indexes.includes(r.candidate_index)) seen.candidate_indexes.push(r.candidate_index);
        continue;
      }
      blocking.set(h.hazard.id, {
        hazard_id: h.hazard.id,
        type: h.hazard.type,
        description: h.hazard.description,
        reason: h.reason,
        location: h.hazard.location,
        source_name: h.hazard.provenance.source_name,
        source_date: h.hazard.provenance.source_date,
        candidate_indexes: [r.candidate_index],
      });
    }
  }

  const none = routes.length === 0;
  return {
    outcome: none ? 'NO_VERIFIED_SAFE_ROUTE' : 'ROUTES',
    routes,
    rejected: rejected.map((r) => ({ route_id: r.route_id, candidate_index: r.candidate_index, safety_result: r.safety_result })),
    primary_rejected: all[0]?.safety_result.status === 'REJECT',
    blocking_hazards: [...blocking.values()],
    message: none
      ? `No verified safe route found for your ${formatHeight(truck.height_m)} truck. ` +
        `All ${all.length} route${all.length === 1 ? '' : 's'} the router proposed cross${all.length === 1 ? 'es' : ''} a restriction listed below. ` +
        'DrayVision will not show a route it could not verify.'
      : null,
  };
}
