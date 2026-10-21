import { DateTime } from 'luxon';
import { daysBetween, slotsForDay, type HoursRow } from './availability';

const TZ = 'America/New_York';
const weekdays: HoursRow[] = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
  weekday,
  start: '09:00',
  end: '17:00',
  breakStart: '12:00',
  breakEnd: '13:00',
}));
const rules = (over: Partial<Parameters<typeof slotsForDay>[3]> = {}) => ({
  durationMin: 30,
  bufferMin: 0,
  timezone: TZ,
  earliest: new Date(0),
  latest: new Date('2100-01-01'),
  ...over,
});
const local = (d: Date) => DateTime.fromJSDate(d, { zone: TZ }).toFormat('HH:mm');

describe('availability engine', () => {
  it('fills working hours in 15-minute steps around the break', () => {
    const slots = slotsForDay('2026-10-21', weekdays, [], rules());
    expect(slots.map(local).slice(0, 3)).toEqual(['09:00', '09:15', '09:30']);
    expect(slots.map(local)).not.toContain('11:45'); // would end at 12:15, inside the break
    expect(slots.map(local)).toContain('11:30');
    expect(slots.map(local)).toContain('13:00');
    expect(slots.map(local).at(-1)).toBe('16:30');
    expect(slots).toHaveLength(13 + 13); // 09:00–11:30 and 13:00–16:30
  });

  it('respects existing bookings and the service buffer', () => {
    const day = '2026-10-21';
    const tenAm = DateTime.fromISO(`${day}T10:00`, { zone: TZ });
    const busy = [{ start: tenAm.toJSDate(), end: tenAm.plus({ minutes: 40 }).toJSDate() }]; // 30 min + 10 buffer
    const slots = slotsForDay(day, weekdays, busy, rules({ bufferMin: 10 })).map(local);
    // 09:30 + 30 + 10 buffer = 10:10 > 10:00, so 09:30 is out; 09:15 + 40 = 09:55 fits.
    expect(slots).toContain('09:15');
    expect(slots).not.toContain('09:30');
    expect(slots).not.toContain('10:00');
    expect(slots).not.toContain('10:30');
    expect(slots).toContain('10:45');
  });

  it('drops slots before the notice cut-off and after the horizon', () => {
    const day = '2026-10-21';
    const earliest = DateTime.fromISO(`${day}T14:05`, { zone: TZ }).toJSDate();
    const latest = DateTime.fromISO(`${day}T15:30`, { zone: TZ }).toJSDate();
    expect(slotsForDay(day, weekdays, [], rules({ earliest, latest })).map(local)).toEqual([
      '14:15',
      '14:30',
      '14:45',
      '15:00',
      '15:15',
    ]);
  });

  it('keeps 09:00 local on both DST transition days', () => {
    // 2026-03-08 (spring forward) and 2026-11-01 (fall back) are Sundays: open them for the test.
    const spring = slotsForDay('2026-03-08', weekdays, [], rules());
    const fall = slotsForDay('2026-11-01', weekdays, [], rules());
    const before = slotsForDay('2026-03-07', weekdays, [], rules());
    expect(local(spring[0])).toBe('09:00');
    expect(local(fall[0])).toBe('09:00');
    // UTC offset changes across the transition: 14:00Z (EST) vs 13:00Z (EDT).
    expect(before[0].toISOString()).toBe('2026-03-07T14:00:00.000Z');
    expect(spring[0].toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(fall[0].toISOString()).toBe('2026-11-01T14:00:00.000Z');
    // Same number of slots as any other day: no hour gained or lost inside clinic hours.
    expect(spring).toHaveLength(before.length);
    expect(fall).toHaveLength(before.length);
  });

  it('lists local days inclusively across a DST change', () => {
    expect(daysBetween('2026-10-31', '2026-11-02', TZ)).toEqual([
      '2026-10-31',
      '2026-11-01',
      '2026-11-02',
    ]);
  });

  it('closes days without hours', () => {
    expect(
      slotsForDay(
        '2026-10-25',
        weekdays.filter((h) => h.weekday !== 7),
        [],
        rules(),
      ),
    ).toEqual([]);
  });
});
