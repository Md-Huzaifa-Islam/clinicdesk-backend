import { DateTime, Interval } from 'luxon';

export const SLOT_STEP_MINUTES = 15;

export interface HoursRow {
  weekday: number;
  start: string;
  end: string;
  breakStart: string | null;
  breakEnd: string | null;
}

export interface Busy {
  start: Date;
  /** End of the block, buffer included. */
  end: Date;
}

export interface SlotRules {
  durationMin: number;
  bufferMin: number;
  timezone: string;
  /** Slots must start at or after this instant (now + minimum notice). */
  earliest: Date;
  /** Slots must start before this instant (booking horizon). */
  latest: Date;
}

function at(date: DateTime, hhmm: string): DateTime {
  const [h, m] = hhmm.split(':').map(Number);
  // Wall-clock time in the clinic zone: on DST days 09:00 stays 09:00 local.
  return DateTime.fromObject(
    { year: date.year, month: date.month, day: date.day, hour: h, minute: m },
    { zone: date.zone },
  );
}

/** Working windows for one local day: hours minus the break. */
export function workingWindows(day: DateTime, hours: HoursRow[]): Interval[] {
  const row = hours.find((h) => h.weekday === day.weekday);
  if (!row) return [];
  const open = at(day, row.start);
  const close = at(day, row.end);
  if (!row.breakStart || !row.breakEnd) return [Interval.fromDateTimes(open, close)];
  return [
    Interval.fromDateTimes(open, at(day, row.breakStart)),
    Interval.fromDateTimes(at(day, row.breakEnd), close),
  ].filter((i) => i.isValid && i.length('minutes') > 0);
}

/**
 * Bookable start times for one provider on one local day. A slot fits when the visit ends
 * inside a working window and [start, end + buffer) overlaps no existing block. The
 * database's exclusion constraint enforces the same rule at insert time.
 */
export function slotsForDay(
  dayISO: string,
  hours: HoursRow[],
  busy: Busy[],
  rules: SlotRules,
): Date[] {
  const day = DateTime.fromISO(dayISO, { zone: rules.timezone });
  const out: Date[] = [];
  for (const window of workingWindows(day, hours)) {
    let start = window.start!;
    while (start.plus({ minutes: rules.durationMin }) <= window.end!) {
      const s = start.toJSDate();
      const blockEnd = start.plus({ minutes: rules.durationMin + rules.bufferMin }).toJSDate();
      const free = !busy.some((b) => b.start < blockEnd && s < b.end);
      if (free && s >= rules.earliest && s < rules.latest) out.push(s);
      start = start.plus({ minutes: SLOT_STEP_MINUTES });
    }
  }
  return out;
}

/** Local calendar days from `from` to `to` inclusive (YYYY-MM-DD). */
export function daysBetween(from: string, to: string, timezone: string, maxDays = 62): string[] {
  const out: string[] = [];
  let d = DateTime.fromISO(from, { zone: timezone }).startOf('day');
  const end = DateTime.fromISO(to, { zone: timezone }).startOf('day');
  while (d <= end && out.length < maxDays) {
    out.push(d.toISODate()!);
    d = d.plus({ days: 1 });
  }
  return out;
}

/** The local day (YYYY-MM-DD) an instant falls on in the clinic zone. */
export function localDay(instant: Date, timezone: string): string {
  return DateTime.fromJSDate(instant, { zone: timezone }).toISODate()!;
}

/** UTC bounds of a local day, for querying bookings. */
export function dayBounds(dayISO: string, timezone: string): { start: Date; end: Date } {
  const d = DateTime.fromISO(dayISO, { zone: timezone }).startOf('day');
  return { start: d.toJSDate(), end: d.plus({ days: 1 }).toJSDate() };
}
