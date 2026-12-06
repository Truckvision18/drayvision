import { haversineM, type TrackingPoint, type TrackingSession } from '@drayvision/shared';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { config } from '../config';
import { useLocation } from '../location/LocationContext';
import { useNav } from '../navigation/NavContext';

export type StopReason = 'driver' | 'trip-ended' | 'expired';

export interface PortTrackingValue {
  /** The driver's own sharing session, or null when nothing is being shared. */
  session: TrackingSession | null;
  busy: boolean;
  /** What just happened, in plain words (started, stopped, ended). */
  message: string | null;
  error: string | null;
  /** Explicit, per-trip opt-in: only ever called from the driver's own tap on the disclosure. */
  start(terminalId: string, moveId: string | null): Promise<void>;
  /** Stop now. Always available, while driving too, and always clears sharing on this phone. */
  stop(reason?: StopReason): Promise<void>;
}

const Ctx = createContext<PortTrackingValue | null>(null);

const MAX_BATCH = 500; // the API's per-request limit
const MAX_TIMER_MS = 2_147_483_647; // setTimeout's limit

const clock = (iso: string): string => new Date(iso).toISOString().slice(11, 16);

/**
 * Opt-in gate-wait sharing for ONE trip (Phase 11).
 *
 *  - Nothing is sent unless the driver started a session (consent: true) for this trip.
 *  - Positions outside the session's zone (a circle around the move's gate) are never kept or
 *    sent: they don't leave the phone. Inside it, at most one position per
 *    `config.ports.trackingSampleSeconds` is kept and sent in small batches.
 *  - It stops when the driver taps Stop, when the trip ends (arrived, or ended in Navigate), and
 *    at the session's expiry. Stopping always clears sharing on this phone, even offline; the
 *    server closes the session on its own at expiry.
 *  - The server keeps only the anonymous gate wait; raw positions are deleted within its
 *    retention period (shown in the disclosure, from the server's own terms).
 */
export function PortTrackingProvider({ children }: { children: React.ReactNode }) {
  const api = useApi();
  const { fix } = useLocation();
  const { state } = useNav();
  const [session, setSession] = useState<TrackingSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sessionRef = useRef<TrackingSession | null>(null);
  sessionRef.current = session;
  const buffer = useRef<TrackingPoint[]>([]);
  const lastKept = useRef(0);
  /** The server has as many positions as one gate visit needs: keep nothing more. */
  const full = useRef(false);
  /** Stop was tapped: from that moment nothing new is kept. */
  const stopping = useRef(false);
  const inFlight = useRef<Promise<void> | null>(null);

  const reset = useCallback((text: string | null) => {
    buffer.current = [];
    lastKept.current = 0;
    full.current = false;
    stopping.current = false;
    sessionRef.current = null;
    setSession(null);
    if (text) setMessage(text);
  }, []);

  // A session started before the app restarted carries on (the driver can stop it right away).
  useEffect(() => {
    let live = true;
    api.currentTracking().then(
      (s) => {
        if (live && s && s.state === 'ACTIVE' && !sessionRef.current) setSession(s);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api]);

  const sendOnce = useCallback(async (): Promise<void> => {
    const s = sessionRef.current;
    if (!s || buffer.current.length === 0) return;
    const batch = buffer.current.slice(0, MAX_BATCH);
    const drop = () => {
      buffer.current = buffer.current.filter((p) => !batch.includes(p));
    };
    try {
      await api.sendTrackingPoints(s.id, batch);
      drop();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'TRACKING_ENDED') {
        reset(e.message);
      } else if (e instanceof ApiError && e.code === 'TRACKING_LIMIT') {
        full.current = true;
        buffer.current = [];
      } else if (e instanceof ApiError && e.status < 500 && e.status !== 429) {
        drop(); // refused for good: never retried
      }
      // Offline / 5xx / 429: kept (bounded) for the next send.
    }
  }, [api, reset]);

  /** Send what's waiting. Concurrent callers share the send in flight, then send anything newer. */
  const flush = useCallback(async (): Promise<void> => {
    while (inFlight.current) await inFlight.current;
    const run = sendOnce().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = run;
    await run;
  }, [sendOnce]);

  // Keep in-zone positions only. Out-of-zone fixes are ignored here, so they never leave the phone.
  useEffect(() => {
    if (!session || !fix || full.current || stopping.current) return;
    const p = config.ports;
    if (fix.accuracyM > p.trackingMaxAccuracyM) return;
    if (fix.timestamp - lastKept.current < p.trackingSampleSeconds * 1000) return;
    if (haversineM(fix.location, session.zone.center) > session.zone.radius_m) return;
    lastKept.current = fix.timestamp;
    buffer.current.push({ t: new Date(fix.timestamp).toISOString(), lng: fix.location.lng, lat: fix.location.lat, accuracy_m: fix.accuracyM });
    if (buffer.current.length > p.trackingMaxBuffered) buffer.current.splice(0, buffer.current.length - p.trackingMaxBuffered);
    if (buffer.current.length >= p.trackingBatchPoints) void flush();
  }, [fix, session, flush]);

  useEffect(() => {
    if (!session) return;
    const id = setInterval(() => void flush(), config.ports.trackingFlushSeconds * 1000);
    return () => clearInterval(id);
  }, [session, flush]);

  const stop = useCallback(
    async (reason: StopReason = 'driver') => {
      const s = sessionRef.current;
      if (!s || stopping.current) return;
      stopping.current = true;
      setBusy(true);
      setError(null);
      // Positions kept before Stop go first, so a gate passage already made still counts.
      await flush().catch(() => undefined);
      try {
        const r = await api.stopTracking(s.id);
        reset(r.message);
      } catch {
        reset(
          reason === 'expired'
            ? 'Trip sharing has ended.'
            : `Stopped on this phone — nothing more is sent. The server closes this trip on its own by ${clock(s.expires_at)} UTC.`,
        );
      } finally {
        setBusy(false);
      }
    },
    [api, flush, reset],
  );
  const stopRef = useRef(stop);
  stopRef.current = stop;

  // It stops on its own at expiry…
  useEffect(() => {
    if (!session) return;
    const ms = Math.min(Math.max(0, Date.parse(session.expires_at) - Date.now()), MAX_TIMER_MS);
    const id = setTimeout(() => void stopRef.current('expired'), ms);
    return () => clearTimeout(id);
  }, [session]);

  // …and when the trip ends: arrived at the gate, or ended from Navigate.
  const onTrip = useRef(false);
  useEffect(() => {
    const phase = state.phase;
    if (phase === 'navigating' || phase === 'rerouting') {
      onTrip.current = true;
      return;
    }
    if (onTrip.current && (phase === 'arrived' || phase === 'idle')) {
      onTrip.current = false;
      if (sessionRef.current) void stopRef.current('trip-ended');
    }
  }, [state.phase]);

  const start = useCallback(
    async (terminalId: string, moveId: string | null) => {
      setBusy(true);
      setError(null);
      setMessage(null);
      try {
        // Anything kept for a previous session goes first; the server then closes that session.
        if (sessionRef.current) await flush().catch(() => undefined);
        const s = await api.startTracking({ terminal_id: terminalId, move_id: moveId, consent: true });
        buffer.current = [];
        lastKept.current = 0;
        full.current = false;
        stopping.current = false;
        sessionRef.current = s;
        setSession(s);
        setMessage(s.message);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : 'Couldn’t start sharing — check your connection and try again.');
      } finally {
        setBusy(false);
      }
    },
    [api, flush],
  );

  const value = useMemo(() => ({ session, busy, message, error, start, stop }), [session, busy, message, error, start, stop]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePortTracking(): PortTrackingValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('usePortTracking must be used inside <PortTrackingProvider>');
  return v;
}
