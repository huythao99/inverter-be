import { gmt7DateKey } from './services/redis-daily-totals.service';

// The Redis day key of 10-number inverter frames must be the Vietnam day
// whatever the server timezone (the server runs Asia/Ho_Chi_Minh).
describe('gmt7DateKey', () => {
  afterEach(() => jest.restoreAllMocks());

  const cases: [string, string][] = [
    ['2026-12-08T16:59:59Z', '2026-12-08'], // 23:59:59 VN
    ['2026-12-08T17:00:00Z', '2026-12-09'], // 00:00 VN
    ['2026-12-08T19:00:00Z', '2026-12-09'], // 02:00 VN
    ['2026-12-08T23:59:00Z', '2026-12-09'], // 06:59 VN
    ['2026-12-09T00:30:00Z', '2026-12-09'], // 07:30 VN
  ];

  it.each([0, -420, 300])('server offset %i min', (offset) => {
    jest.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(offset);
    for (const [at, day] of cases) expect(gmt7DateKey(new Date(at))).toBe(day);
  });
});
