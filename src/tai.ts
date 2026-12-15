/**
 * TAI (International Atomic Time) timestamp utilities for the NMOS registry.
 *
 * This module provides functions for working with TAI timestamps in the format
 * used by NMOS IS-04: colon-separated seconds:nanoseconds.
 */

/**
 * Converts a JavaScript Date to a TAI timestamp string.
 * Format: seconds:nanoseconds (IS-04 style).
 * Defaults to current time if no date is provided.
 */
const TAI_UTC_OFFSET = 37; // leap seconds accumulated since 1972, current value since 2017-01-01

export function taiFromDate(d: Date = new Date()): string {
  const sec = Math.floor(d.getTime() / 1000) + TAI_UTC_OFFSET;
  const ns = (d.getTime() % 1000) * 1_000_000;
  return `${sec}:${ns}`;
}

let _lastTai = "0:0";

/**
 * Per-process sub-millisecond offset (0..999,999 ns). Wall-clock TAI values have millisecond
 * resolution, so two registry instances sharing a database would otherwise produce identical
 * timestamps for writes in the same millisecond, and `paging.since/until` cursors cannot tell such
 * resources apart. A random offset per process makes that collision about a million times rarer.
 */
const INSTANCE_NS_OFFSET = Math.floor(Math.random() * 1_000_000);

/**
 * Returns a strictly monotonically increasing TAI timestamp.
 * If the wall clock would produce the same or earlier timestamp as the last
 * call, the nanosecond counter is incremented by 1 to ensure uniqueness.
 * This prevents sort collisions when multiple resources are registered within
 * the same millisecond.
 */
export function taiNow(): string {
  const [cs, cns] = taiFromDate().split(":").map(Number);
  const candidate = `${cs}:${cns + INSTANCE_NS_OFFSET}`;
  if (compareTai(candidate, _lastTai) > 0) {
    _lastTai = candidate;
  } else {
    let [s, ns] = _lastTai.split(":").map(Number);
    ns += 1;
    if (ns >= 1_000_000_000) {
      s += 1;
      ns = 0;
    }
    _lastTai = `${s}:${ns}`;
  }
  return _lastTai;
}

/**
 * Compares two TAI timestamp strings.
 * Returns negative if a < b, positive if a > b, or 0 if equal.
 */
export function compareTai(a: string, b: string): number {
  const [as, ans] = a.split(":").map(Number);
  const [bs, bns] = b.split(":").map(Number);
  if (as !== bs) return as - bs;
  return ans - bns;
}
