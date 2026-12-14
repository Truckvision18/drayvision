import { existsSync, readFileSync } from 'node:fs';
import { TerminalDirectoryFileSchema, type TerminalRecord } from '@drayvision/shared';
import { fromRoot } from '../paths.js';

/**
 * The NY/NJ terminal directory (Phase 11): which facilities are port terminals, their published
 * gate hours and moves, and where each record came from. Loaded once at boot from
 * `ports.directoryFiles`; an invalid or missing file stops the boot (like the camera registry) —
 * a terminal record without its source is never served.
 */
export class TerminalDirectory {
  private readonly byId: ReadonlyMap<string, TerminalRecord>;

  private constructor(
    readonly version: string,
    readonly records: readonly TerminalRecord[],
  ) {
    this.byId = new Map(records.map((r) => [r.facility_id, r]));
  }

  static load(files: readonly string[]): TerminalDirectory {
    const versions: string[] = [];
    const records: TerminalRecord[] = [];
    for (const file of files) {
      const path = fromRoot(file);
      if (!existsSync(path)) throw new Error(`Terminal directory ${file} not found (ports.directoryFiles)`);
      const parsed = TerminalDirectoryFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 10).map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
        throw new Error(`Invalid terminal directory ${file}:\n${issues}`);
      }
      versions.push(parsed.data.version);
      records.push(...parsed.data.records);
    }
    return TerminalDirectory.of(records, versions.join('+'));
  }

  static of(records: readonly TerminalRecord[], version: string): TerminalDirectory {
    const seen = new Set<string>();
    for (const r of records) {
      if (seen.has(r.facility_id)) throw new Error(`Terminal ${r.facility_id} appears twice in the terminal directory`);
      seen.add(r.facility_id);
    }
    return new TerminalDirectory(version, records);
  }

  get(facilityId: string): TerminalRecord | null {
    return this.byId.get(facilityId) ?? null;
  }
}
