import { InverterScheduleController } from './controllers/inverter-schedule.controller';
import { buildAuditSummary } from './services/audit-log.service';

describe('inverter schedule on / off', () => {
  const make = (doc: Record<string, unknown> | null, gridOff = false) =>
    new InverterScheduleController(
      { findByUserIdAndDeviceId: () => Promise.resolve(doc) } as never,
      { isOff: () => Promise.resolve(gridOff) } as never,
      { getHardwareScheduleValue: () => Promise.resolve(null) } as never,
      { isBlacklisted: () => false } as never,
      { findByUserIdAndDeviceId: () => Promise.resolve(null) } as never,
    );
  const SCHED = 'start=08:00&end=17:00&value=48001500';

  it('serves an empty schedule to the device while it is off', async () => {
    const r = (await make({
      userId: 'u',
      deviceId: 'GTIControl1',
      schedule: SCHED,
      enabled: false,
    }).findByUserIdAndDeviceId('u', 'GTIControl1', 'hardware')) as Record<
      string,
      unknown
    >;
    expect(r.schedule).toBe('');
    expect(r.scheduleOff).toBe(true);
  });

  it('keeps the slots when on (older records without the flag too)', async () => {
    const r = (await make({
      userId: 'u',
      deviceId: 'GTIControl1',
      schedule: SCHED,
    }).findByUserIdAndDeviceId('u', 'GTIControl1', 'hardware')) as Record<
      string,
      unknown
    >;
    expect(r.schedule).toBe(SCHED);
  });

  it('grid-tie off still wins (OFF slots)', async () => {
    const r = (await make(
      { userId: 'u', deviceId: 'GTIControl1', schedule: SCHED, enabled: false },
      true,
    ).findByUserIdAndDeviceId('u', 'GTIControl1', 'hardware')) as Record<
      string,
      unknown
    >;
    expect(r.gridTieOff).toBe(true);
  });

  it('activity log line', () => {
    const e = (after: string) =>
      buildAuditSummary({
        kind: 'inverter',
        action: 'schedule',
        before: 'ENABLED=1',
        after,
      });
    expect(e('ENABLED=0')).toBe('Tắt lập lịch (chạy theo cài đặt)');
    expect(e('ENABLED=1')).toBe('Bật lập lịch');
  });
});
