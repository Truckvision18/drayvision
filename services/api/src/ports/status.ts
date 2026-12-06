import type { AppConfig } from '../../config/index.js';
import type { TerminalStatus } from '@drayvision/shared';

/**
 * Source (c) of the wait estimate: what a terminal itself publishes about its gates — lowest
 * trust, and only where the feed's display rights are verified. None is verified yet, so the
 * default provider is 'none' and terminals' own status pages are LINKED (status_link), never shown.
 * 'mock' exists for dev / test only.
 */
export interface TerminalStatusProvider {
  readonly name: 'none' | 'mock';
  status(facilityId: string): Promise<TerminalStatus | null>;
}

export const noTerminalStatus: TerminalStatusProvider = {
  name: 'none',
  async status() {
    return null;
  },
};

/** Fixture statuses set by tests (`set`); nothing by default. */
export class MockTerminalStatus implements TerminalStatusProvider {
  readonly name = 'mock' as const;
  private readonly byId = new Map<string, TerminalStatus>();

  set(facilityId: string, status: TerminalStatus | null): void {
    if (status) this.byId.set(facilityId, status);
    else this.byId.delete(facilityId);
  }

  async status(facilityId: string): Promise<TerminalStatus | null> {
    return this.byId.get(facilityId) ?? null;
  }
}

export function createTerminalStatusProvider(config: AppConfig): TerminalStatusProvider {
  if (config.ports.statusProvider === 'none') return noTerminalStatus;
  if (config.environment !== 'dev' && config.environment !== 'test') {
    throw new Error(`ports.statusProvider "mock" is for dev / test only, not ${config.environment}`);
  }
  return new MockTerminalStatus();
}
