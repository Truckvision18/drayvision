import type { CameraRegistry } from './cameras.js';
import { RIGHTS_REGISTRY_VERSION, type RightsEntry } from './registry.js';

const yn = (b: boolean): string => (b ? 'yes' : 'no');
/** Table-cell safe. */
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Render docs/RIGHTS.md. Deterministic: no timestamps beyond the registry versions. */
export function renderRightsMarkdown(entries: readonly RightsEntry[], cameras: CameraRegistry): string {
  const lines: string[] = [
    '# DrayVision data rights',
    '',
    '<!-- GENERATED FILE — do not edit by hand. Source: services/api/src/rights/registry.ts -->',
    '<!-- Regenerate with: npm run rights:doc -->',
    '',
    `Registry version: \`${RIGHTS_REGISTRY_VERSION}\``,
    '',
    'What we may display, cache, proxy and store from each source, and how it must be attributed.',
    'Pilot and prod refuse to serve any source whose status is not `verified`.',
    '',
    '| Source | Status | Display | Cache (max TTL) | Proxy | Store derived | Attribution |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const e of entries) {
    const ttl = !e.mayCache ? 'no' : e.maxCacheTtlSeconds === null ? 'yes (config TTL)' : `yes (≤ ${e.maxCacheTtlSeconds}s)`;
    lines.push(
      `| \`${e.id}\` ${e.name} | **${e.status}** | ${yn(e.mayDisplay)} | ${ttl} | ${yn(e.mayProxy)} | ${yn(e.mayStoreDerived)} | ${e.attribution ?? '—'} |`,
    );
  }
  lines.push('', '## Details', '');
  for (const e of entries) {
    lines.push(`### ${e.name} (\`${e.id}\`)`, '');
    lines.push(`- Provider: ${e.provider}`);
    lines.push(`- Data: ${e.dataTypes.join('; ')}`);
    lines.push(`- Terms: ${e.termsUrl ?? 'not yet located'}`);
    lines.push(`- Verified: ${e.verifiedAt ? `${e.verifiedAt} by ${e.verifiedBy ?? 'unknown'}` : 'not verified'}`);
    lines.push(`- Notes: ${e.notes}`, '');
  }
  lines.push(...renderCameraSection(cameras));
  return lines.join('\n');
}

/** The camera rights registry (Phase 8): source postures, then every registered camera. */
function renderCameraSection(reg: CameraRegistry): string[] {
  const lines: string[] = [
    '## Traffic cameras (Phase 8)',
    '',
    '<!-- Source: data/cameras/registry.json (the production camera rights registry) -->',
    '',
    `Camera registry version: \`${reg.version}\``,
    '',
    'A camera is served only if it is registered here. The API refuses any other camera id, and it',
    'never fetches an image for a camera that is not AUTHORIZED_EMBED.',
    '',
    '- **AUTHORIZED_EMBED**: written authorization is on file. Our server fetches the still at the',
    "  camera's refresh interval, never per device, and the app shows it with its timestamp in",
    '  large type.',
    '- **LINK_ONLY**: the app shows name, location and last-known conditions, with a link to the',
    '  official camera page. It shows no image. This is a feature, not an error state.',
    '- **DO_NOT_USE**: never served. The entry is kept so the decision is remembered.',
    '',
    '### Camera sources',
    '',
    '| Source | New cameras start as | Refresh floor | Image rate limit | Terms |',
    '|---|---|---|---|---|',
  ];
  const sources = [...reg.sources.values()].filter((s) => !s.mock);
  for (const s of sources) {
    const rl = s.rate_limit ? `${s.rate_limit.calls} per ${s.rate_limit.per_seconds} s` : 'none published';
    lines.push(`| \`${s.id}\` ${cell(s.name)} | **${s.default_rights_status}** | ${s.min_refresh_interval_s} s | ${rl} | ${s.terms_url ?? 'not yet located'} |`);
  }
  lines.push('');
  for (const s of sources) {
    lines.push(`#### ${s.name} (\`${s.id}\`)`, '');
    lines.push(`- Operator: ${s.operator}`);
    lines.push(`- Attribution: ${s.attribution}`);
    lines.push(`- Official site: ${s.official_site_url ?? 'per camera'}`);
    lines.push(`- Data rights entry: ${s.rights_id ? `\`${s.rights_id}\`` : 'none'}`);
    lines.push(`- Inventory: ${s.inventory}`);
    lines.push(`- Posture: ${s.posture}`, '');
  }
  lines.push('### Registered cameras', '');
  const cams = reg.entries.filter((c) => !reg.sources.get(c.source)?.mock);
  if (cams.length === 0) {
    lines.push('_No cameras are registered yet._ Until a camera is added here, with its evidence, the API serves none.', '');
    return lines;
  }
  lines.push('| Camera | Source | Type | Status | Evidence | Recorded | Refresh |', '|---|---|---|---|---|---|---|');
  for (const c of cams) {
    const ev = c.rights_evidence;
    const evidence = [ev.authorized_by && `authorized by ${ev.authorized_by}`, ev.terms_url, ev.agreement_ref && `ref ${ev.agreement_ref}`, ev.note].filter(Boolean).join('; ');
    lines.push(
      `| \`${c.camera_id}\` ${cell(c.name)} | ${c.source} | ${c.kind} | **${c.rights_status}** | ${cell(evidence)} | ${c.recorded_at} by ${cell(c.recorded_by)} | ${c.refresh_interval_s} s |`,
    );
  }
  lines.push('');
  return lines;
}
