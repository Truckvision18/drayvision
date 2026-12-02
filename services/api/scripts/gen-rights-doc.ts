import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../config/index.js';
import { loadCameraRegistry, PRODUCTION_CAMERA_REGISTRY_FILES } from '../src/rights/cameras.js';
import { rightsRegistry } from '../src/rights/registry.js';
import { renderRightsMarkdown } from '../src/rights/render.js';
import { repoRoot } from '../src/paths.js';

const out = resolve(repoRoot, 'docs/RIGHTS.md');
// The production camera registry, validated with pilot's rules (no mock sources).
const pilot = loadConfig('pilot', {}, {});
const cameras = loadCameraRegistry(PRODUCTION_CAMERA_REGISTRY_FILES, { environment: 'pilot', minRefreshIntervalSeconds: pilot.cameras.minRefreshIntervalSeconds });
writeFileSync(out, renderRightsMarkdown(rightsRegistry, cameras));
console.log(`wrote ${out}`);
