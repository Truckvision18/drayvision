import { Writable } from 'node:stream';
import { SECRET_ENV_VARS } from '../../config/index.js';

/**
 * Log scrubbing (Phase 13). Every log line the API and the worker write passes through
 * `ScrubbingStream` on its way out, AFTER pino's serializers have run — so whatever a log call
 * contains (an error from a provider with the key in its URL, a request body, a route geometry),
 * no API key / token and no driver location reaches the log:
 *
 *  - the VALUE of every configured secret (provider keys, ops token, webhook URL, database and
 *    cache passwords) is replaced wherever it appears;
 *  - credentials in URLs and headers (`?key=`, `access_token=`, `Bearer …`) are replaced;
 *  - location fields (`lat`, `lng`, `origin`, `geometry`, `near`, `bbox`, …), location query
 *    parameters and coordinate pairs in text are replaced with `[LOCATION]`.
 *
 * Request logs keep method, path (scrubbed), route pattern, status, timing and the request id —
 * never the client's IP address or headers.
 */

export const REDACTED = '[REDACTED]';
export const LOCATION = '[LOCATION]';

/** Other environment variables whose values are credentials. */
const OTHER_SECRET_VARS = ['OPS_TOKEN', 'METRICS_PSEUDONYM_KEY', 'ALERT_WEBHOOK_URL', 'MAPTILER_KEY', 'MAPTILER_CLIENT_KEY', 'POSTGRES_PASSWORD'];
const CONNECTION_VARS = ['DATABASE_URL', 'REDIS_URL'];

/** Keys whose values are a location (any case, `-` or `_`). */
const LOCATION_KEYS = new Set(
  [
    'lat', 'lng', 'lon', 'latitude', 'longitude', 'location', 'coords', 'coordinates', 'geometry', 'origin', 'destination',
    'near', 'bbox', 'point', 'points', 'trace', 'focus', 'waypoints', 'shape', 'address_location', 'device_location', 'position', 'exclude',
  ].map((k) => k.toLowerCase()),
);
/** Keys whose values are credentials. */
const SECRET_KEYS = new Set(['authorization', 'cookie', 'set-cookie', 'x-ops-token', 'password', 'secret', 'api_key', 'apikey', 'access_token', 'token', 'x-api-key']);

const QUERY_SECRET = /\b(key|api_key|apikey|access_token|token|client_secret|signature|sig|password)=([^&\s"'#]+)/gi;
const QUERY_LOCATION = /\b(near|bbox|lat|lng|lon|origin|destination|location|point|focus|center|coords)=([^&\s"'#]+)/gi;
const AUTH_SCHEME = /\b(Bearer|OAuth|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/g;
/** Two numbers that look like a coordinate pair: at least 3 decimals each ("-74.15123, 40.68011"). */
const COORD_PAIR = /-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/g;
/** "lat: 40.68", "lng=-74.1" inside text. */
const COORD_FIELD = /\b(lat|lng|lon|latitude|longitude)("?\s*[:=]\s*)-?\d{1,3}(?:\.\d+)?/gi;

/** The secret values to scrub, from the process environment (only values long enough to be secrets). */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const k of [...SECRET_ENV_VARS, ...OTHER_SECRET_VARS]) {
    const v = env[k]?.trim();
    if (v && v.length >= 6) out.add(v);
  }
  for (const k of CONNECTION_VARS) {
    const v = env[k]?.trim();
    if (!v) continue;
    try {
      const u = new URL(v);
      if (u.password && decodeURIComponent(u.password).length >= 4) {
        out.add(u.password);
        out.add(decodeURIComponent(u.password));
      }
    } catch {
      // not a URL: nothing to extract
    }
  }
  // Longest first, so a secret containing another is replaced whole.
  return [...out].sort((a, b) => b.length - a.length);
}

export function scrubText(s: string, secrets: readonly string[]): string {
  let out = s;
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join(REDACTED);
  return out
    .replace(QUERY_SECRET, (_m, k: string) => `${k}=${REDACTED}`)
    .replace(AUTH_SCHEME, (_m, k: string) => `${k} ${REDACTED}`)
    .replace(QUERY_LOCATION, (_m, k: string) => `${k}=${LOCATION}`)
    .replace(COORD_PAIR, LOCATION)
    .replace(COORD_FIELD, (_m, k: string, sep: string) => `${k}${sep}${LOCATION}`);
}

const norm = (k: string): string => k.toLowerCase().replace(/-/g, '_');
const isCoordPair = (v: unknown[]): boolean =>
  v.length === 2 &&
  typeof v[0] === 'number' &&
  typeof v[1] === 'number' &&
  Math.abs(v[0]) <= 180 &&
  Math.abs(v[1]) <= 90 &&
  (!Number.isInteger(v[0]) || !Number.isInteger(v[1]));

export function scrubValue(v: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 12) return '[…]';
  if (typeof v === 'string') return scrubText(v, secrets);
  if (Array.isArray(v)) return isCoordPair(v) ? LOCATION : v.map((x) => scrubValue(x, secrets, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const n = norm(k);
      if (LOCATION_KEYS.has(n)) out[k] = x === null || x === undefined ? x : LOCATION;
      else if (SECRET_KEYS.has(n) || SECRET_KEYS.has(k.toLowerCase())) out[k] = x === null || x === undefined ? x : REDACTED;
      else out[k] = scrubValue(x, secrets, depth + 1);
    }
    return out;
  }
  return v;
}

/** Scrub one serialized log line (JSON, or plain text as a fallback). */
export function scrubLine(line: string, secrets: readonly string[]): string {
  try {
    return JSON.stringify(scrubValue(JSON.parse(line), secrets));
  } catch {
    return scrubText(line, secrets);
  }
}

/**
 * A newline-delimited log stream that scrubs each line before passing it on. pino / Fastify
 * write here (`logger: { stream }`); so does the worker's logger.
 */
export class ScrubbingStream extends Writable {
  private buffer = '';

  constructor(
    private readonly target: { write(s: string): unknown },
    private readonly secrets: readonly string[],
  ) {
    super();
  }

  override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim() !== '') this.target.write(scrubLine(line, this.secrets) + '\n');
      nl = this.buffer.indexOf('\n');
    }
    cb();
  }

  override _final(cb: (err?: Error | null) => void): void {
    if (this.buffer.trim() !== '') this.target.write(scrubLine(this.buffer, this.secrets) + '\n');
    this.buffer = '';
    cb();
  }
}

/** The logging surface ops code uses (pino / Fastify's logger has it too). */
export interface OpsLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** A small JSON-lines logger for processes without Fastify (the worker, scripts). Scrubbed. */
export function jsonLogger(opts: { service: string; env: NodeJS.ProcessEnv; target?: { write(s: string): unknown }; now?: () => Date }): OpsLogger {
  const stream = new ScrubbingStream(opts.target ?? process.stdout, secretValues(opts.env));
  const write = (level: 'info' | 'warn' | 'error', obj: object, msg?: string): void => {
    const line = JSON.stringify({ level, time: (opts.now ?? (() => new Date()))().toISOString(), service: opts.service, msg, ...serializeErrors(obj) });
    stream.write(line + '\n');
  };
  return { info: (o, m) => write('info', o, m), warn: (o, m) => write('warn', o, m), error: (o, m) => write('error', o, m) };
}

function serializeErrors(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = v instanceof Error ? { type: v.name, message: v.message, stack: v.stack } : v;
  return out;
}

/** Fastify request serializer: method, scrubbed path, route pattern. No IP, no headers. */
export function requestSerializer(req: { method: string; url: string; routeOptions?: { url?: string } }): Record<string, unknown> {
  return { method: req.method, url: req.url, route: req.routeOptions?.url };
}

/** A safe client-supplied request id, or null (then we generate one). */
export function acceptRequestId(header: unknown): string | null {
  const v = Array.isArray(header) ? header[0] : header;
  return typeof v === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(v) ? v : null;
}
