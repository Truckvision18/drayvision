/**
 * Repo-level scaffold guarantees. These protect the project's ground rules, not features:
 * secrets stay out of git, data stays out of git, every data file has a version + provenance
 * shape, and the mobile app never talks to a metered provider directly.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FacilitySchema, RestrictionDatasetSchema, RestrictionManifestSchema } from '@drayvision/shared';
import { createHash } from 'node:crypto';
import { getRights } from '../services/api/src/rights/registry.js';
import { GoldenCorpusSchema } from '../services/api/src/safety/golden.js';
import { z } from 'zod';
import { SECRET_ENV_VARS } from '../services/api/config/index.js';

const root = resolve(import.meta.dirname, '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe('repository hygiene', () => {
  it('.gitignore excludes secrets and raw/OSM data', () => {
    const gi = read('.gitignore').split('\n').map((l) => l.trim());
    for (const required of ['.env', 'extracts/', '*.osm.pbf', 'data/raw/']) expect(gi).toContain(required);
  });

  it('.env.example declares every secret the API knows about', () => {
    const example = read('infra/.env.example');
    for (const k of SECRET_ENV_VARS) expect(example, k).toMatch(new RegExp(`^${k}=`, 'm'));
  });

  it('.env.example contains no real-looking secret values', () => {
    for (const line of read('infra/.env.example').split('\n')) {
      const m = /^(MAPTILER_KEY|MAPTILER_CLIENT_KEY|OPS_TOKEN|TOLLSMART_API_KEY|GOOGLE_MAPS_API_KEY|NY511_API_KEY)=(.*)$/.exec(line);
      if (m) expect(m[2], m[1]).toBe('');
    }
  });

  it('required docs exist', () => {
    for (const p of ['README.md', 'docs/RIGHTS.md', 'docs/COSTS.md']) expect(existsSync(join(root, p)), p).toBe(true);
  });

  it('COSTS.md carries the component-comparison caveat and pilot planning range', () => {
    const costs = read('docs/COSTS.md');
    expect(costs).toMatch(/different components/i);
    expect(costs).toMatch(/\$500.{1,3}\$2,500/);
    expect(costs).toMatch(/Phase 13/);
  });
});

describe('data directories validate against the shared schemas', () => {
  const records = (dir: string) =>
    readdirSync(join(root, 'data', dir))
      .filter((x) => x.endsWith('.json') && x !== 'manifest.json')
      .map((f) => [f, JSON.parse(read(`data/${dir}/${f}`))] as const);

  it.each(['restrictions', 'facilities'])('data/%s has a versioned manifest', (dir) => {
    expect((JSON.parse(read(`data/${dir}/manifest.json`)) as { datasetVersion?: string }).datasetVersion).toBeTruthy();
  });

  it('every restriction dataset version is valid, intact and fully sourced (no provenance = not verified)', () => {
    const manifest = RestrictionManifestSchema.parse(JSON.parse(read('data/restrictions/manifest.json')));
    expect(manifest.versions.map((v) => v.version)).toContain(manifest.datasetVersion);
    for (const v of manifest.versions) {
      const raw = read(`data/restrictions/${v.file}`);
      expect(createHash('sha256').update(raw).digest('hex'), `${v.file} sha256`).toBe(v.sha256);
      const r = RestrictionDatasetSchema.safeParse(JSON.parse(raw));
      expect(r.success, `${v.file}: ${r.success ? '' : JSON.stringify(r.error.issues[0])}`).toBe(true);
      if (!r.success) continue;
      expect(r.data.version).toBe(v.version);
      expect(r.data.records).toHaveLength(v.records);
      for (const rec of r.data.records) expect(getRights(rec.provenance.rights_id), `${rec.id} rights id`).toBeDefined();
      // The known gap is stated in the data itself, not only in docs.
      expect(r.data.known_gaps.join(' ')).toMatch(/absence of a restriction record is not evidence/i);
    }
  });

  it('every facility record is a valid Facility', () => {
    for (const [f, body] of records('facilities')) {
      const r = z.object({ records: z.array(FacilitySchema) }).safeParse(body);
      expect(r.success, `${f}: ${r.success ? '' : JSON.stringify(r.error.issues[0])}`).toBe(true);
    }
  });

  it('the golden corpus uses complete truck profiles, shared types and provenance on every case', () => {
    // A golden case must pin a fully specified rig — a guessed profile would make it meaningless.
    for (const f of readdirSync(join(root, 'data/test-routes')).filter((x) => x.endsWith('.json'))) {
      const r = GoldenCorpusSchema.safeParse(JSON.parse(read(`data/test-routes/${f}`)));
      expect(r.success, `${f}: ${r.success ? '' : JSON.stringify(r.error.issues[0])}`).toBe(true);
    }
  });
});

describe('mobile never calls a metered provider directly', () => {
  const forbidden = [/valhalla|graphhopper|:8002\b|:8989\b/i, /api\.maptiler\.com/i, /maps\.googleapis\.com/i, /tollsmart/i, /511ny\.org/i, /MAPTILER_KEY|GOOGLE_MAPS_API_KEY|NY511_API_KEY|TOLLSMART_API_KEY/];
  const files = walk(join(root, 'apps/mobile/src')).filter((f) => /\.(ts|tsx|js|json)$/.test(f));

  it('has source files to check', () => expect(files.length).toBeGreaterThan(0));

  it.each(forbidden.map((r) => [r.source, r] as const))('no reference to %s', (_label, re) => {
    const hits = files.filter((f) => re.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});

describe('one mapping SDK for the whole app', () => {
  const mobilePkg = JSON.parse(read('apps/mobile/package.json')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const deps = Object.keys({ ...mobilePkg.dependencies, ...mobilePkg.devDependencies });

  it('MapLibre React Native is the only map SDK dependency', () => {
    const mapSdks = deps.filter((d) => /map(s|box|libre|kit)|google-?maps|leaflet|here-|tomtom|mapview/i.test(d) && d !== '@maplibre/maplibre-react-native');
    expect(mapSdks).toEqual([]);
    expect(deps).toContain('@maplibre/maplibre-react-native');
  });

  it('only src/map/ (plus the GPS feed) talks to the map SDK — every map goes through MapView', () => {
    const files = walk(join(root, 'apps/mobile/src')).filter((f) => /\.(ts|tsx)$/.test(f));
    const importers = files
      .filter((f) => /from '@maplibre\/maplibre-react-native'/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(join(root, 'apps/mobile/src').length + 1));
    const allowed = (f: string) => f.startsWith('map/') || f === 'location/LocationContext.tsx';
    expect(importers.filter((f) => !allowed(f))).toEqual([]);
    // ...and the GPS feed only uses location services, never a map component.
    const loc = read('apps/mobile/src/location/LocationContext.tsx');
    expect(loc).not.toMatch(/\b(Map|Camera|Layer|GeoJSONSource|Marker)\b.*from '@maplibre/);
  });
});

describe('one parked-only gate for the whole app (Phase 8)', () => {
  const src = join(root, 'apps/mobile/src');
  const rel = (f: string) => f.slice(src.length + 1).split('\\').join('/');
  const files = walk(src).filter((f) => /\.(ts|tsx)$/.test(f));

  it('cameras, previews, uploads, sponsored content, the stops directory, profile editing and the navigation-only shell all use safety/parkedGate', () => {
    const uses: Array<[string, RegExp]> = [
      ['cameras/CameraStill.tsx', /useParkedGate\('cameras'\)/],
      ['cameras/RouteCameras.tsx', /<ParkedOnly surface="cameras">/],
      ['map/MapLayersContext.tsx', /useParkedGate\('cameras'\)/],
      ['preview/StreetImages.tsx', /<ParkedOnly surface="previews">/],
      ['preview/AerialPreview.tsx', /<ParkedOnly surface="previews">/],
      ['preview/DriverPhotos.tsx', /<ParkedOnly surface="previews">/],
      ['screens/ReportsScreen.tsx', /useParkedGate\('uploads'\)/],
      ['contrib/AddWhatYouKnow.tsx', /<ParkedOnly surface="uploads">/],
      ['contrib/MyContributions.tsx', /<ParkedOnly surface="uploads"/],
      ['map/MapLayersContext.tsx', /useParkedGate\('sponsored'\)/],
      ['screens/ProfileEditor.tsx', /surface="profile-edit"/],
      ['port/GateReports.tsx', /<ParkedOnly surface="uploads">/],
      ['port/TrackingOptIn.tsx', /<ParkedOnly surface="uploads"/],
      ['screens/PortScreen.tsx', /<ParkedOnly surface="cameras">/],
      // Phase 12: sponsored cards / the advertiser detail page, and the stops & services directory.
      ['sponsored/SponsoredCard.tsx', /<ParkedOnly surface="sponsored"/],
      ['sponsored/SponsoredDetail.tsx', /<ParkedOnly surface="sponsored">/],
      ['screens/StopsScreen.tsx', /<ParkedOnly surface="directory">/],
      ['App.tsx', /useNavigationOnly\(\)/],
    ];
    for (const [file, use] of uses) {
      const code = read(`apps/mobile/src/${file}`);
      expect({ file, imports: /from '\.{1,2}\/safety\/parkedGate'/.test(code), uses: use.test(code) }).toEqual({ file, imports: true, uses: true });
    }
  });

  it('no other module decides what "parked" unlocks', () => {
    const offenders = files
      .filter((f) => !['safety/parkedGate.tsx', 'safety/motionGate.ts'].includes(rel(f)))
      .filter((f) => /['"`]parked['"`]|MotionGateContext|isAllowed\(|useMotionState/.test(readFileSync(f, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('Phase 10: one module opens the camera (system camera, fresh capture, never the photo library), only from the parked-only panel', () => {
    const importers = files.filter((f) => /from 'react-native-image-picker'/.test(readFileSync(f, 'utf8'))).map(rel);
    expect(importers).toEqual(['contrib/camera.ts']);
    const cam = read('apps/mobile/src/contrib/camera.ts');
    expect(cam).not.toMatch(/launchImageLibrary/);
    expect(cam).toMatch(/saveToPhotos: false/);
    const callers = files.filter((f) => /\btakePhoto\(/.test(readFileSync(f, 'utf8'))).map(rel).filter((f) => f !== 'contrib/camera.ts');
    expect(callers).toEqual(['contrib/AddWhatYouKnow.tsx']);
    // The no-photo-zone check comes first: the photo policy is asked before takePhoto() in the same flow.
    const panel = read('apps/mobile/src/contrib/AddWhatYouKnow.tsx');
    expect(panel.indexOf('api.photoPolicy(')).toBeGreaterThan(-1);
    expect(panel.indexOf('api.photoPolicy(')).toBeLessThan(panel.indexOf('takePhoto()'));
  });

  it('Phase 11: positions leave the phone from one module, only inside an opted-in session; nothing sponsored touches it', () => {
    const senders = files.filter((f) => /sendTrackingPoints\(/.test(readFileSync(f, 'utf8'))).map(rel);
    expect(senders).toEqual(['api/client.ts', 'port/PortTrackingContext.tsx']);
    const ctx = read('apps/mobile/src/port/PortTrackingContext.tsx');
    // Only fixes inside the session's zone are kept, and starting always carries the driver's consent.
    expect(ctx).toMatch(/haversineM\(fix\.location, session\.zone\.center\) > session\.zone\.radius_m\) return;/);
    expect(ctx).toMatch(/startTracking\(\{ terminal_id: terminalId, move_id: moveId, consent: true \}\)/);
    const starters = files.filter((f) => /\.start\(terminalId, moveId\)|tracking\.start\(/.test(readFileSync(f, 'utf8'))).map(rel);
    expect(starters).toEqual(['port/TrackingOptIn.tsx']);
    // Advertisers get aggregate port-area placement only: no sponsored/advertiser code reads tracking or wait data.
    const sponsoredCode = files.filter((f) => rel(f) !== 'api/client.ts' && (/sponsor|advertis/i.test(rel(f)) || /SponsoredListing/.test(readFileSync(f, 'utf8'))));
    expect(sponsoredCode.length).toBeGreaterThan(0);
    for (const f of sponsoredCode) expect({ file: rel(f), port: /port\/(PortTrackingContext|GateReports|TrackingOptIn)|usePortTracking|currentTracking|sendTrackingPoints/.test(readFileSync(f, 'utf8')) }).toEqual({ file: rel(f), port: false });
  });

  it('camera images reach the app only through our API: one still call, no image URLs from the camera source', () => {
    const cameraCode = files.filter((f) => rel(f).startsWith('cameras/')).map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(cameraCode).toMatch(/api\.cameraStill\(/);
    expect(cameraCode).not.toMatch(/still_url|fetch\(|uri: camera\./);
  });
});

describe('Phase 12: sponsored content and metrics are walled off from routes, safety results and estimates (API)', () => {
  const src = join(root, 'services/api/src');
  const rel = (f: string) => f.slice(src.length + 1).split('\\').join('/');
  const files = walk(src).filter((f) => f.endsWith('.ts'));
  const imports = (f: string) => [...readFileSync(f, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]!);

  it('routing, safety validation, tolls, traffic, port wait estimates and Know Before You Go never import the sponsored or metrics modules', () => {
    const guarded = files.filter((f) => /^(safety\/|ports\/|providers\/|facilities\/|routes\/(routing|safety|ports|preview|traffic|cameras)\.ts$)/.test(rel(f)));
    expect(guarded.length).toBeGreaterThan(10);
    for (const f of guarded) expect({ file: rel(f), imports: imports(f).filter((i) => /(^|\/)(sponsored|metrics)\//.test(i)) }).toEqual({ file: rel(f), imports: [] });
  });

  it('the sponsored module reads no route, safety, toll, traffic or port data', () => {
    const sponsored = files.filter((f) => rel(f).startsWith('sponsored/'));
    expect(sponsored.length).toBeGreaterThan(3);
    for (const f of sponsored) expect({ file: rel(f), imports: imports(f).filter((i) => /(^|\/)(safety|ports|providers\/(routing|tolls|traffic|valhalla)|routes)\b/.test(i)) }).toEqual({ file: rel(f), imports: [] });
  });

  it('sponsored events and driver activity have no account, device or position column', () => {
    const sql = read('services/api/migrations/008_sponsored.sql');
    const table = (name: string) => new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\(([\\s\\S]*?)\\n\\);`).exec(sql)?.[1] ?? '';
    for (const t of ['sponsored_events', 'driver_activity_days', 'metric_counters']) {
      expect(table(t), t).not.toBe('');
      expect(table(t), t).not.toMatch(/account|device|session|geom|lng|lat|ip_/i);
    }
  });
});
