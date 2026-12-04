import {
  hourlyAuditText,
  hourlyCommand,
  hourlySlotAt,
  parseHourlyInput,
} from './constants/hybrid-schedule';
import { HybridSettingService } from './services/hybrid-setting.service';

const LIMITS = { cap: 6000, vcut: 42, vcv: 56.5 };

describe('hourly schedule (§14) input', () => {
  it('accepts slots, overnight included, and builds the device command', () => {
    const r = parseHourlyInput(
      {
        en: true,
        def: { PMAX: 6000, VEXP: 50 },
        slots: [
          { from: '17:00', to: '21:00', PMAX: 5000, VEXP: 48.04 },
          { from: '22:00', to: '06:00', PMAX: 2000, VEXP: 52 },
        ],
      },
      LIMITS,
    );
    expect(r.errors).toEqual([]);
    expect(r.value?.slots[0].VEXP).toBe(48);
    const cmd = hourlyCommand({ ...r.value!, ver: 4 });
    expect(cmd).toEqual({
      cmd: 'SCHED',
      v: 4,
      en: 1,
      d: [6000, 50],
      k: [
        [1020, 1260, 5000, 48],
        [1320, 360, 2000, 52],
      ],
    });
    expect(hourlySlotAt(r.value!, 1400)).toBe(1);
    expect(hourlySlotAt(r.value!, 100)).toBe(1);
    expect(hourlySlotAt(r.value!, 600)).toBe(-1);
    expect(hourlyAuditText(r.value!)).toContain('22:00–06:00 2000 W / 52 V');
  });

  it('rejects overlap, empty slots, too many slots and values out of range', () => {
    const bad = parseHourlyInput(
      {
        en: true,
        def: { PMAX: 6000, VEXP: 50 },
        slots: [
          { from: '22:00', to: '06:00', PMAX: 2000, VEXP: 52 },
          { from: '05:00', to: '07:00', PMAX: 2000, VEXP: 52 },
          { from: '08:00', to: '08:00', PMAX: 2000, VEXP: 52 },
          { from: '09:00', to: '10:00', PMAX: 4000, VEXP: 60 },
        ],
      },
      { cap: 3000, vcut: 21, vcv: 56.5 },
    );
    const keys = bad.errors.map((e) => e.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'def.PMAX',
        'slots.1.time',
        'slots.2.time',
        'slots.3.PMAX',
        'slots.3.VEXP',
      ]),
    );
    expect(bad.value).toBeUndefined();
    const many = parseHourlyInput(
      {
        def: { PMAX: 3000, VEXP: 50 },
        slots: Array.from({ length: 7 }, (_, i) => ({
          from: `0${i}:00`,
          to: `0${i}:30`,
          PMAX: 1000,
          VEXP: 50,
        })),
      },
      LIMITS,
    );
    expect(many.errors.map((e) => e.key)).toContain('slots');
  });
});

describe('hourly schedule resend on version mismatch', () => {
  const make = (hourly: unknown) => {
    const sent: unknown[] = [];
    const model = {
      findOne: () => ({
        select: () => ({
          lean: () => ({
            exec: () => Promise.resolve(hourly ? { hourly } : null),
          }),
        }),
      }),
    };
    const mqtt = {
      emitHybridSchedule: (_u: string, _d: string, p: unknown) => {
        sent.push(p);
        return Promise.resolve();
      },
    };
    const svc = new HybridSettingService(
      model as never,
      mqtt as never,
      { emit: () => true } as never,
    );
    return { svc, sent };
  };
  const frame = (body: string) => ({
    userId: 'u',
    deviceId: 'H',
    data: { raw: `$${body}*00` },
  });
  const ours = { ver: 3, en: true, def: { PMAX: 6000, VEXP: 50 }, slots: [] };

  it('re-sends ours when the device runs another version, once a minute', async () => {
    const { svc, sent } = make(ours);
    await svc.onDeviceSchedule(frame('SCHED,VER=2,EN=1,ST=OK'));
    await svc.onDeviceSchedule(frame('SCHED,VER=2,EN=1,ST=OK'));
    expect(sent).toEqual([{ cmd: 'SCHED', v: 3, en: 1, d: [6000, 50], k: [] }]);
  });

  it('does nothing when the versions match or for other frames', async () => {
    const { svc, sent } = make(ours);
    await svc.onDeviceSchedule(frame('SCHED,VER=3,EN=1,ST=OK'));
    await svc.onDeviceSchedule(frame('TLM,ST=RUN'));
    expect(sent).toEqual([]);
  });

  it('turns off a schedule nobody owns here', async () => {
    const { svc, sent } = make(null);
    await svc.onDeviceSchedule(frame('SCHED,VER=7,EN=1,ST=OK'));
    expect(sent).toEqual([{ cmd: 'SCHED', v: 8, en: 0 }]);
  });
});
