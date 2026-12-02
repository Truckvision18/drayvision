import { httpStill } from './adapters/http-still.js';
import { mockStill } from './adapters/mock.js';
import type { CameraImageAdapter } from './types.js';

/**
 * Image adapters by name (a camera's registry entry says which one fetches its still). Most
 * authorized sources need only `http-still`; a source with its own image API gets an adapter
 * here once its documentation is in hand — endpoints are never guessed.
 */
const ADAPTERS = new Map<string, CameraImageAdapter>([
  [httpStill.name, httpStill],
  [mockStill.name, mockStill],
]);

export function registerCameraImageAdapter(adapter: CameraImageAdapter): void {
  ADAPTERS.set(adapter.name, adapter);
}

export function cameraImageAdapters(): ReadonlyMap<string, CameraImageAdapter> {
  return ADAPTERS;
}
