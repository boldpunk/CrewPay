import { describe, expect, it } from 'vitest';
import { buildIcs, departureUtc } from '../src/calc/ics';
import type { FlightForm } from '../src/calc/flights';

const f = (x: Partial<FlightForm>): FlightForm => ({ id: 'f1', date: '2026-12-20', route: 'TAS-DXB', block: '3:30', night: '', duty: '', dh: false, ...x });

describe('ics', () => {
  it('converts local departure to UTC', () => {
    expect(departureUtc(f({ dep: '02:10', depTz: 5 }))!.toISOString()).toBe('2026-12-19T21:10:00.000Z');
    expect(departureUtc(f({}))).toBeNull();
  });

  it('timed event with alarm for roster flights, all-day otherwise', () => {
    const ics = buildIcs(
      [f({ dep: '14:05', depTz: 5, night: '0:40' }), f({ id: 'f2', route: 'DXB-TAS', date: '2026-12-31', dh: true }), f({ id: 'f2' }), f({ id: 'f3', route: '' })],
      { now: new Date('2026-12-13T00:00:00Z') },
    );
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(ics).toContain('DTSTART:20261220T090500Z');
    expect(ics).toContain('DTEND:20261220T123500Z');
    expect(ics).toContain('TRIGGER:-PT180M');
    expect(ics).toContain('SUMMARY:DH DXB-TAS');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261231');
    expect(ics).toContain('DTEND;VALUE=DATE:20270101');
    expect(ics.replace(/\r\n /g, '')).toContain('DESCRIPTION:Полётное 3:30 · ночные 0:40 · вылет 14:05 местн.\\nCrewPay');
    for (const line of ics.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  });
});
