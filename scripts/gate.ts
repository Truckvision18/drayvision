/**
 * The Phase 14 go-live gate: `npm run gate` (or `npm run gate -- --json`).
 *
 * Evaluates every go-live checklist item from what the repository can check itself plus the
 * evidence files in docs/gate/ (formats: docs/GO_LIVE.md). Prints PASS / FAIL / NEEDS EVIDENCE per
 * item and exits non-zero unless every item passes. It never writes evidence.
 *
 *   --json            the report as JSON (save it: it is the evidence for rollout.stageApprovals.PILOT)
 *   --evidence <dir>  read evidence from another directory (default docs/gate)
 */
import { resolve } from 'node:path';
import { evaluateGate, formatGate, loadGateWorld, readEvidence } from '../services/api/src/rollout/gate.js';

const args = process.argv.slice(2);
const at = args.indexOf('--evidence');
const dir = resolve(import.meta.dirname, '..', at >= 0 && args[at + 1] ? args[at + 1]! : 'docs/gate');
const report = evaluateGate(loadGateWorld(), readEvidence(dir));
process.stdout.write(`${args.includes('--json') ? JSON.stringify(report, null, 2) : formatGate(report)}\n`);
process.exit(report.passed ? 0 : 1);
