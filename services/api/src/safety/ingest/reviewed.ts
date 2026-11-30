import { HazardReportSchema, HazardSchema, type Hazard } from '@drayvision/shared';
import { z } from 'zod';
import type { AdapterResult, RawFile, SourceMeta } from './types.js';

/**
 * Reviewed driver reports — accepted by a reviewer in the review queue, exported with
 * GET /review/hazard-reports/export. Only ACCEPTED reports with a verified record are used;
 * each becomes a record with REVIEWED_DRIVER_REPORT provenance (the report id, the reviewer's
 * decision date and evidence). When the API serves a dataset containing it, the report is
 * marked SHIPPED and the reporter is thanked in the app.
 */
export function reviewedSourceMeta(raw: RawFile): SourceMeta {
  return {
    source_id: 'drayvision-reviewed-reports',
    source_name: 'DrayVision driver reports (reviewed)',
    source_kind: 'REVIEWED_DRIVER_REPORT',
    dataset_version: `review export ${raw.retrieved_at}`,
    url: raw.url,
    retrieved_at: raw.retrieved_at,
    rights_id: 'driver-contributions',
  };
}

export function reviewedRecords(json: string, o: { raw: RawFile }): AdapterResult {
  const meta = reviewedSourceMeta(o.raw);
  const { reports } = z.object({ reports: z.array(HazardReportSchema) }).parse(JSON.parse(json));
  const records: Hazard[] = [];
  for (const r of reports) {
    if (r.status !== 'ACCEPTED' && r.status !== 'SHIPPED') continue;
    const rec = r.review?.record;
    if (!rec) continue;
    records.push(
      HazardSchema.parse({
        id: `report-${r.id}`,
        type: rec.type,
        location: rec.location,
        geometry: rec.geometry,
        value: rec.value,
        restriction: rec.restriction,
        hazmat_classes: rec.hazmat_classes,
        description: `${rec.description} (driver report, verified: ${rec.evidence})`,
        provenance: {
          source_id: meta.source_id,
          source_name: meta.source_name,
          source_kind: 'REVIEWED_DRIVER_REPORT',
          source_date: r.review!.decided_at.slice(0, 10),
          dataset_version: meta.dataset_version,
          source_record_id: r.id,
          retrieved_at: meta.retrieved_at,
          url: meta.url,
          rights_id: meta.rights_id,
        },
        confidence: rec.confidence,
      }),
    );
  }
  return { meta, raw: [o.raw], records, notes: [`${records.length} reviewed driver reports.`] };
}
