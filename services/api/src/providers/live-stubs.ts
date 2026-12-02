import { ProviderNotImplementedError, type ImageryProvider } from './types.js';

/**
 * Live provider shells. Each validates its credentials at construction (so a misconfigured
 * pilot fails at boot, not mid-trip) and throws 501 until its phase implements the call.
 * Endpoint shapes are intentionally NOT guessed here — they come from the vendor docs/contract.
 */
function requireKey(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is required for this provider`);
  return value;
}

export class GoogleImagery implements ImageryProvider {
  readonly name = 'google';
  readonly rightsId = 'google-imagery';
  constructor(env: NodeJS.ProcessEnv) {
    requireKey('GOOGLE_MAPS_API_KEY', env.GOOGLE_MAPS_API_KEY);
  }
  async preview(): Promise<never> {
    throw new ProviderNotImplementedError('Google imagery', 'Phase 9');
  }
}
