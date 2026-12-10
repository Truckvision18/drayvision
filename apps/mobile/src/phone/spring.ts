/**
 * A critically damped spring, solved exactly: no overshoot, carries the release velocity of a
 * drag into the settle. UIKit animates sheet detents with a spring of this shape; the response
 * time (config.phone.spring.responseSeconds) sets how quickly it settles.
 *
 *   x(t) = to + (d0 + (v0 + ω·d0)·t)·e^(−ω·t),   d0 = from − to,   ω = 2π / response
 */
export interface SpringState {
  value: number;
  /** pt per second. */
  velocity: number;
  done: boolean;
}

export function springAt(
  tSeconds: number,
  from: number,
  to: number,
  velocityPerSecond: number,
  opts: { responseSeconds: number; restDistance: number; restVelocity: number },
): SpringState {
  const omega = (2 * Math.PI) / opts.responseSeconds;
  const d0 = from - to;
  const c = velocityPerSecond + omega * d0;
  const decay = Math.exp(-omega * tSeconds);
  const value = to + (d0 + c * tSeconds) * decay;
  const velocity = (velocityPerSecond - omega * c * tSeconds) * decay;
  // restVelocity is configured in pt/ms, like the drag velocities.
  const done = Math.abs(value - to) < opts.restDistance && Math.abs(velocity) < opts.restVelocity * 1000;
  return done ? { value: to, velocity: 0, done } : { value, velocity, done };
}
