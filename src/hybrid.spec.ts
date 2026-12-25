/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
import { MqttAuthService } from './services/mqtt-auth.service';
import {
  HybridSettingService,
  hybridOpenRequest,
} from './services/hybrid-setting.service';
import { HybridDataSchema } from './models/hybrid-data.schema';
import {
  hybridEnergyDelta,
  hybridPendingKeys,
  hybridSetBody,
  mergeHybridConfig,
  hybridVexpFloorKey,
  parseHybridAdvSet,
  parseHybridPatch,
  vnDay,
  hybridEtot,
  hybridEtotDelta,
  hybridPowerCap,
  hybridUnsupported,
  hybridConfigFromCfg,
  stmFwAtLeast,
  hybridEnergyBars,
  hybridDivider1M,
} from './constants/hybrid.constants';
import {
  HybridDataService,
  parseHinvlfFrame,
  activeHybridNak,
  hybridHwTestActive,
} from './services/hybrid-data.service';
import { AUDIT_EVENT } from './utils/audit-context';
import { buildAuditSummary } from './services/audit-log.service';
import { HybridDeviceAuthGuard } from './auth/guards/hybrid-device-auth.guard';
import {
  StmFirmwareService,
  stmImageTailProduct,
  stmProductFor,
  parseStmVersion,
} from './services/stm-firmware.service';
import * as crypto from 'crypto';

const chain = (v: unknown) => ({
  exec: () => Promise.resolve(v),
  lean: () => chain(v),
  maxTimeMS: () => chain(v),
});

// Sample frames from esp32-hybrid PROTOCOL_HINVLF_V1.md.
const CFG_RAW =
  '$CFG,MODE=EXPORT,PCHG=1000,PEXP=1500,PIMP=10,VEXP=50.0,VCUT=42.0,VRES=44.0,PMAX=4000,PCMAX=3000,VCV=56.5,VOVP=60.0,SYS=48,FHZ=50,VGMAX=250,VGMIN=170,VBMAX=69.9,SRC=LOCAL*8F';
const CFG = parseHinvlfFrame(CFG_RAW)!.items;
const LIMITS = { VCV: 56.5, VBMAX: 69.9 };

describe('HINVLF frames', () => {
  it('parses items, bare words and NAK', () => {
    expect(CFG.PEXP).toBe('1500');
    expect(CFG.SRC).toBe('LOCAL');
    const nak = parseHinvlfFrame('$NAK,SET,ERR=RANGE,KEY=PEXP*00')!;
    expect(nak).toEqual({
      type: 'NAK',
      words: ['SET'],
      items: { ERR: 'RANGE', KEY: 'PEXP' },
    });
    expect(parseHinvlfFrame('*LOCK12345#')).toBeNull();
  });

  it('hybrid data schema keeps tlm / cfg / info maps', () => {
    for (const f of ['tlm', 'cfg', 'info', 'lastNak', 'lastSeenAt']) {
      expect(HybridDataSchema.path(f)).toBeDefined();
    }
  });
});

describe('hybrid config rules', () => {
  const base = parseHybridPatch(CFG).patch;

  it('parses + normalises a patch, rejects unknown keys', () => {
    expect(
      parseHybridPatch({ mode: 'load', PEXP: '1500.4', VCUT: 42.04 }),
    ).toEqual({
      patch: { MODE: 'LOAD', PEXP: 1500, VCUT: 42 },
      errors: [],
    });
    expect(parseHybridPatch({ VCV: 50 }).errors[0].key).toBe('VCV');
    expect(parseHybridPatch({ MODE: 'ZERO' }).errors[0].key).toBe('MODE');
    expect(parseHybridPatch({ PMAX: 'abc' }).errors[0].key).toBe('PMAX');
  });

  it('accepts the 5.4.5 / 5.4.10 modes ACCOUPLE and LOADACC', () => {
    for (const m of ['ACCOUPLE', 'LOADACC', 'loadacc']) {
      const r = parseHybridPatch({ MODE: m });
      expect(r.errors).toEqual([]);
      expect(r.patch.MODE).toBe(m.toUpperCase());
    }
  });

  it('pull-along (STM32 < 5.4.19): lower PMAX drags PEXP, PCMAX drags PCHG, VRES drags VEXP', () => {
    const r = mergeHybridConfig(
      base,
      { PMAX: 1200, PCMAX: 800, VRES: 51 },
      { ...LIMITS, fw: '5.4.18' },
    );
    expect(r.errors).toEqual([]);
    expect(r.changes).toEqual({
      PMAX: 1200,
      PCMAX: 800,
      VRES: 51,
      PEXP: 1200,
      PCHG: 800,
      VEXP: 51,
    });
  });

  it('STM32 >= 5.4.19: VEXP floor is VCUT; VRES no longer drags VEXP, VCUT does', () => {
    const fw = { ...LIMITS, fw: '5.4.21' };
    expect(mergeHybridConfig(base, { VRES: 51 }, fw).changes).toEqual({
      VRES: 51,
    });
    const up = mergeHybridConfig(base, { VCUT: 51, VRES: 52 }, fw);
    expect(up.errors).toEqual([]);
    expect(up.changes).toEqual({ VCUT: 51, VRES: 52, VEXP: 51 });
    const keys = (p: object, f = fw) =>
      mergeHybridConfig(base, p, f).errors.map((e) => e.key);
    expect(keys({ VEXP: 43 })).toEqual([]); // between VCUT and VRES: OK now
    expect(keys({ VEXP: 41 })).toEqual(['VEXP']); // < VCUT
    expect(keys({ VEXP: 43 }, { ...LIMITS, fw: '5.4.18' })).toEqual(['VEXP']);
    expect(hybridVexpFloorKey('5.4.10')).toBe('VRES');
    expect(hybridVexpFloorKey('5.4.19')).toBe('VCUT');
    expect(hybridVexpFloorKey(null)).toBe('VCUT');
  });

  it('no pull-along for a key sent in the same patch: validated instead', () => {
    const r = mergeHybridConfig(base, { PMAX: 1200, PEXP: 1500 }, LIMITS);
    expect(r.errors.map((e) => e.key)).toEqual(['PEXP']);
  });

  it('ranges + cross constraints', () => {
    const keys = (p: object) =>
      mergeHybridConfig(base, p, LIMITS).errors.map((e) => e.key);
    expect(keys({ PMAX: 400 })).toContain('PMAX');
    expect(keys({ PIMP: -600 })).toEqual(['PIMP']);
    expect(keys({ PIMP: -500 })).toEqual([]);
    expect(keys({ VCUT: 43.6 })).toEqual(['VCUT']); // > VRES - 0.5
    expect(keys({ VCUT: 43.5 })).toEqual([]);
    expect(keys({ VRES: 56.1 })).toContain('VRES'); // > VCV - 0.5
    expect(keys({ VEXP: 57 })).toEqual(['VEXP']); // > VCV
    expect(keys({ VEXP: 41 })).toEqual(['VEXP']); // < VCUT (STM32 >= 5.4.19)
    // Moving both thresholds together is fine.
    expect(keys({ VCUT: 46, VRES: 48 })).toEqual([]);
  });

  it('SET body for the firmware + pending keys vs $CFG', () => {
    const c = { MODE: 'LOAD' as const, PEXP: 1500, VCUT: 42, PIMP: -50 };
    expect(hybridSetBody(c)).toBe('MODE=LOAD,PEXP=1500,PIMP=-50,VCUT=42.0');
    expect(hybridSetBody({})).toBe('');
    expect(hybridPendingKeys(c, CFG)).toEqual(['MODE', 'PIMP']);
    expect(hybridPendingKeys(c, null)).toEqual([]);
  });
});

describe('hybrid energy', () => {
  const ref = (UP: number, e: number) => ({
    UP,
    EDIS: e,
    ECHG: e,
    EIMP: e,
    EEXP: e,
  });

  it('delta, wrap at 1e7, STM reboot', () => {
    expect(hybridEnergyDelta(ref(100, 50), ref(103, 52)).EDIS).toBe(2);
    expect(hybridEnergyDelta(ref(100, 9_999_999), ref(103, 3)).EDIS).toBe(4);
    expect(hybridEnergyDelta(ref(5000, 800), ref(4, 1)).EDIS).toBe(1);
    // Rebooted while unseen (UP grew less than the wall time).
    expect(hybridEnergyDelta(ref(5000, 800), ref(5100, 7), 3600).EDIS).toBe(7);
    expect(hybridEnergyDelta(ref(5000, 800), ref(8600, 900), 3600).EDIS).toBe(
      100,
    );
  });

  it('VN day is UTC+7', () => {
    expect(vnDay(new Date('2026-10-22T16:59:00Z'))).toBe('2026-10-22');
    expect(vnDay(new Date('2026-10-22T17:00:00Z'))).toBe('2026-10-23');
  });

  it('accumulates $TLM counters and flushes $inc per day', async () => {
    const writes: any[] = [];
    const sets: any[] = [];
    const model = {
      findOne: () => ({
        select: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }),
      }),
      updateOne: (_f: unknown, u: any) => {
        sets.push(u.$set);
        return { exec: () => Promise.resolve({}) };
      },
    };
    const energyModel = {
      bulkWrite: (ops: any[]) => {
        writes.push(...ops);
        return Promise.resolve({});
      },
    };
    const svc = new HybridDataService(model as any, energyModel as any);
    const tlm = (up: number, edis: number) =>
      `$TLM,DEV=HINVLF,ST=RUN,EDIS=${edis},ECHG=0,EIMP=1,EEXP=0,UP=${up}*00`;
    svc.onData({ userId: 'u', deviceId: 'H', data: { raw: tlm(10, 100) } });
    svc.onData({ userId: 'u', deviceId: 'H', data: { raw: tlm(13, 103) } });
    svc.onData({
      userId: 'u',
      deviceId: 'H',
      data: { raw: '$NAK,SET,ERR=LOCAL*00' },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sets[0].tlm.EDIS).toBe('100');
    expect(sets[2].lastNak).toMatchObject({ of: 'SET', err: 'LOCAL' });
    await svc.flushEnergy();
    expect(writes).toHaveLength(1);
    expect(writes[0].updateOne.update.$inc).toEqual({
      edis: 3,
      echg: 0,
      eimp: 0,
      eexp: 0,
    });
  });
});

describe('$ETOT (protocol v1.1)', () => {
  it('parses unsigned 32-bit totals only', () => {
    expect(
      hybridEtot({
        EDIS: '1234567',
        ECHG: '89012',
        EIMP: '0',
        EEXP: '4000000000',
      }),
    ).toEqual({ EDIS: 1234567, ECHG: 89012, EIMP: 0, EEXP: 4000000000 });
    expect(
      hybridEtot({ EDIS: '-1', ECHG: '0', EIMP: '0', EEXP: '0' }),
    ).toBeNull();
    expect(
      hybridEtot({ EDIS: '4294967296', ECHG: '0', EIMP: '0', EEXP: '0' }),
    ).toBeNull();
    expect(hybridEtot({ EDIS: '1', ECHG: '0', EIMP: '0' })).toBeNull();
  });

  it('counts only increases over the largest seen', () => {
    const max = { EDIS: 100, ECHG: 50, EIMP: 10, EEXP: 0 };
    const r = hybridEtotDelta(max, { EDIS: 90, ECHG: 60, EIMP: 10, EEXP: 5 });
    expect(r.delta).toEqual({ EDIS: 0, ECHG: 10, EIMP: 0, EEXP: 5 });
    expect(r.max).toEqual({ EDIS: 100, ECHG: 60, EIMP: 10, EEXP: 5 });
  });

  it('takes a big step back as a counter reset and counts on from it', () => {
    // HybridControl0033: EDIS 44921 -> 27803, EEXP 910 -> 0.
    const max = { EDIS: 44921, ECHG: 30726, EIMP: 46417, EEXP: 910 };
    const r = hybridEtotDelta(max, {
      EDIS: 27803,
      ECHG: 30726,
      EIMP: 46417,
      EEXP: 0,
    });
    expect(r.delta).toEqual({ EDIS: 0, ECHG: 0, EIMP: 0, EEXP: 0 });
    // EEXP fell by only 910 Wh but to under half: also a reset.
    expect(r.max).toEqual({ EDIS: 27803, ECHG: 30726, EIMP: 46417, EEXP: 0 });
    const r2 = hybridEtotDelta(r.max, {
      EDIS: 28303,
      ECHG: 30800,
      EIMP: 46417,
      EEXP: 20,
    });
    expect(r2.delta).toEqual({ EDIS: 500, ECHG: 74, EIMP: 0, EEXP: 20 });
    // A step back of exactly 1000 Wh, above half: still a power-cut loss.
    const r3 = hybridEtotDelta(
      { EDIS: 5000, ECHG: 0, EIMP: 0, EEXP: 0 },
      { EDIS: 4000, ECHG: 0, EIMP: 0, EEXP: 0 },
    );
    expect(r3.max.EDIS).toBe(5000);
  });

  it('counts from $ETOT and stops counting $TLM while it is fresh', async () => {
    const writes: any[] = [];
    const sets: any[] = [];
    const model = {
      findOne: () => ({
        select: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }),
      }),
      updateOne: (_f: unknown, u: any) => {
        sets.push(u.$set);
        return { exec: () => Promise.resolve({}) };
      },
    };
    const energyModel = {
      bulkWrite: (ops: any[]) => {
        writes.push(...ops);
        return Promise.resolve({});
      },
    };
    const svc = new HybridDataService(model as any, energyModel as any);
    const send = (raw: string) =>
      svc.onData({ userId: 'u', deviceId: 'H', data: { raw } });
    send('$ETOT,EDIS=1000,ECHG=500,EIMP=0,EEXP=0*00'); // starting point only
    send('$TLM,DEV=HINVLF,EDIS=1,ECHG=0,EIMP=0,EEXP=0,UP=10*00');
    send('$TLM,DEV=HINVLF,EDIS=9,ECHG=0,EIMP=0,EEXP=0,UP=13*00'); // not counted
    send('$ETOT,EDIS=1010,ECHG=500,EIMP=2,EEXP=0*00');
    send('$ETOT,EDIS=1005,ECHG=501,EIMP=2,EEXP=0*00'); // step back: 0
    await new Promise((r) => setTimeout(r, 10));
    expect(sets[0].etot).toEqual({ EDIS: 1000, ECHG: 500, EIMP: 0, EEXP: 0 });
    expect(sets[4].etotMax).toEqual({
      EDIS: 1010,
      ECHG: 501,
      EIMP: 2,
      EEXP: 0,
    });
    await svc.flushEnergy();
    expect(writes).toHaveLength(1);
    expect(writes[0].updateOne.update.$inc).toEqual({
      edis: 10,
      echg: 1,
      eimp: 2,
      eexp: 0,
    });
  });
});

describe('MqttAuthService ACL for a hybrid device account', () => {
  const cred = {
    _id: 'c1',
    userId: 'u1',
    kind: 'hybrid',
    deviceId: 'H1',
    mqttUsername: 'hyb_H1',
    isActive: true,
  };
  const model = { findOne: () => chain(cred) };
  const config = { get: (_k: string, d?: unknown) => d } as any;
  const svc = new MqttAuthService(model as any, config);

  it.each([
    ['hybrid/u1/H1/data', 'write', true],
    ['hybrid/u1/H1/status', 'write', true],
    ['hybrid/u1/H1/ota/status', 'write', true],
    ['hybrid/u1/H1/cmd/action', 'subscribe', true],
    ['hybrid/u1/H1/cmd/settings', 'read', true],
    ['hybrid/u1/H1/firmware/update', 'subscribe', true],
    ['hybrid/u1/H1/cmd/action', 'write', false],
    ['hybrid/u1/H1/raw', 'write', true],
    ['hybrid/u1/H1/stm/ota/status', 'write', true],
    ['hybrid/u1/H1/stm/update', 'read', true],
    ['hybrid/u1/H1/stm/update', 'write', false],
    ['charger/u1/H1/raw', 'write', false],
    ['hybrid/u1/H1/cmd/grid-tie', 'subscribe', false],
    ['hybrid/u1/H2/data', 'write', false],
    ['hybrid/u2/H1/data', 'write', false],
    ['charger/u1/H1/data', 'write', false],
    ['hybrid/u1/+/data', 'subscribe', false],
  ])('%s %s -> %s', async (topic, acc, ok) => {
    expect(await svc.checkAcl('hyb_H1', topic, acc as any)).toBe(ok);
  });

  it('app account of the owner may read hybrid topics', async () => {
    const app = new MqttAuthService(
      {
        findOne: () => chain({ ...cred, kind: 'app', mqttUsername: 'app_u1' }),
      } as any,
      config,
    );
    expect(await app.checkAcl('app_u1', 'hybrid/u1/H1/data', 'read')).toBe(
      true,
    );
    expect(await app.checkAcl('app_u1', 'hybrid/u2/H1/data', 'read')).toBe(
      false,
    );
  });

  it('app account never reads the UART debug log; the CMS does', async () => {
    const app = new MqttAuthService(
      {
        findOne: () => chain({ ...cred, kind: 'app', mqttUsername: 'app_u1' }),
      } as any,
      config,
    );
    expect(await app.checkAcl('app_u1', 'hybrid/u1/H1/raw', 'read')).toBe(
      false,
    );
    expect(await app.checkAcl('app_u1', 'hybrid/u1/H1/raw', 'subscribe')).toBe(
      false,
    );
    // "#" subscription passes, each /raw message is then refused on read.
    expect(await app.checkAcl('app_u1', 'hybrid/u1/H1/#', 'subscribe')).toBe(
      true,
    );
    const cms = new MqttAuthService(
      {
        findOne: () =>
          chain({ ...cred, kind: 'cms', mqttUsername: 'cms_viewer' }),
      } as any,
      config,
    );
    expect(await cms.checkAcl('cms_viewer', 'hybrid/u1/H1/raw', 'read')).toBe(
      true,
    );
  });
});

describe('HybridSettingService', () => {
  function setup(doc: unknown) {
    const log: string[] = [];
    const model = {
      findOne: () => chain(doc),
      updateOne: (_f: unknown, u: any) => {
        log.push(`db:${JSON.stringify(u.$set.config)}`);
        return chain({});
      },
    };
    const mqtt = {
      emitSyncHybridSettings: (_u: string, d: string) => {
        log.push(`settings:${d}`);
        return Promise.resolve();
      },
      emitHybridCommand: (_u: string, d: string, c: string) => {
        log.push(`cmd:${d}:${c}`);
        return Promise.resolve();
      },
      emitHybridSet: (_u: string, d: string, set: string) => {
        log.push(`set:${d}:${set}`);
        return Promise.resolve();
      },
    };
    const events = {
      emit: (name: string, e: any) =>
        log.push(`${name}:${e.kind}:${e.action}:${e.before}->${e.after}`),
    };
    const svc = new HybridSettingService(
      model as any,
      mqtt as any,
      events as any,
    );
    return { svc, log };
  }

  it('sends the change once (SET), keeps the pull for old firmware, audits', async () => {
    const { svc, log } = setup({ config: { MODE: 'EXPORT' } });
    const r = await svc.update('u1', 'H1', { PMAX: 1000 }, CFG);
    expect(r.config).toEqual({ MODE: 'EXPORT', PMAX: 1000, PEXP: 1000 });
    expect(r.set).toBe('MODE=EXPORT,PEXP=1000,PMAX=1000');
    expect(r.request).toMatchObject({
      config: { PMAX: 1000, PEXP: 1000 },
      set: 'PEXP=1000,PMAX=1000',
    });
    expect(log).toEqual([
      'db:{"MODE":"EXPORT","PMAX":1000,"PEXP":1000}',
      'set:H1:PEXP=1000,PMAX=1000',
      'settings:H1',
      `${AUDIT_EVENT}:hybrid:settings:MODE=EXPORT->PEXP=1000,PMAX=1000`,
    ]);
  });

  it('5.4.43 keys: nothing stored or sent for an older machine', async () => {
    const { svc, log } = setup({ config: {} });
    await expect(
      svc.update('u1', 'H1', { PMAXOG: 1000 }, CFG),
    ).rejects.toThrow();
    await expect(
      svc.update('u1', 'H1', { MODE: 'LOADHOLD' }, CFG, undefined, '5.4.41'),
    ).rejects.toThrow();
    expect(log).toEqual([]);
    await svc.update('u1', 'H1', { PMAXOG: 1000 }, { ...CFG, PMAXOG: '3500' });
    expect(log).toContain('set:H1:PMAXOG=1000');
  });

  it('per-row apply: a change the machine has not confirmed stays in the request', async () => {
    const at = new Date(Date.now() - 5_000);
    const { svc, log } = setup({
      config: { MODE: 'EXPORT', PIMP: 50 },
      request: { config: { PIMP: 50 }, set: 'PIMP=50', at },
    });
    const r = await svc.update(
      'u1',
      'H1',
      { PMAX: 1000 },
      CFG,
      undefined,
      null,
      new Date(at.getTime() - 1000),
    );
    expect(r.request).toMatchObject({
      config: { PIMP: 50, PMAX: 1000, PEXP: 1000 },
    });
    expect(log).toContain('set:H1:PEXP=1000,PIMP=50,PMAX=1000');
    // Machine already reported a newer $CFG: the old request is done.
    const b = setup({
      config: {},
      request: { config: { PIMP: 50 }, set: 'PIMP=50', at },
    });
    const r2 = await b.svc.update(
      'u1',
      'H1',
      { PMAX: 1000 },
      CFG,
      undefined,
      null,
      new Date(),
    );
    expect(r2.request?.config).toEqual({ PMAX: 1000, PEXP: 1000 });
  });

  it('open request: until a newer $CFG or 3 minutes', () => {
    const at = new Date('2026-10-24T10:00:00Z');
    const t0 = at.getTime();
    const req = { config: { PEXP: 1 }, set: 'PEXP=1', at };
    expect(hybridOpenRequest(req, new Date(t0 - 1000), t0 + 60_000)).toBe(req);
    expect(hybridOpenRequest(req, new Date(t0 + 1000), t0 + 2000)).toBeNull();
    expect(hybridOpenRequest(req, null, t0 + 4 * 60_000)).toBeNull();
    expect(hybridOpenRequest(null)).toBeNull();
  });

  it('rejects invalid values with per-key errors, stores nothing', async () => {
    const { svc, log } = setup(null);
    await expect(
      svc.update('u1', 'H1', { VCUT: 4 }, CFG),
    ).rejects.toMatchObject({
      response: { errors: [{ key: 'VCUT' }] },
    });
    expect(log).toEqual([]);
  });

  it('empty without a stored setting', async () => {
    const { svc } = setup(null);
    expect(await svc.get('u1', 'H1')).toMatchObject({ config: {}, set: '' });
  });

  it('commands: only FAULT_RST / STOP / RUN / SAVE', async () => {
    const { svc, log } = setup(null);
    await svc.command('u1', 'H1', 'fault_rst');
    expect(log).toEqual([
      'cmd:H1:FAULT_RST',
      `${AUDIT_EVENT}:hybrid:command:null->FAULT_RST`,
    ]);
    await svc.command('u1', 'H1', 'SAVE'); // "Lưu" of the advanced menu
    expect(log[2]).toBe('cmd:H1:SAVE');
    await expect(svc.command('u1', 'H1', 'FWU')).rejects.toThrow();
  });
});

describe('HybridDeviceAuthGuard (firmware HTTP calls)', () => {
  const hash = (p: string) =>
    crypto.createHash('sha256').update(p).digest('hex');
  const cred = {
    userId: 'u1',
    kind: 'hybrid',
    deviceId: 'H1',
    mqttUsername: 'hyb_H1',
    mqttPasswordHash: hash('secret'),
    isActive: true,
  };
  const model = {
    findOne: (f: any) =>
      chain(f.mqttUsername === 'hyb_H1' && f.kind === 'hybrid' ? cred : null),
  };
  const config = { get: (_k: string, d?: unknown) => d } as any;
  const guard = new HybridDeviceAuthGuard(
    new MqttAuthService(model as any, config),
  );
  const ctx = (auth: string | undefined, params: any, query: any = {}) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: auth ? { authorization: auth } : {},
          params,
          query,
        }),
      }),
    }) as any;
  const basic = (u: string, p: string) =>
    'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

  it('accepts the own account on its own device', async () => {
    await expect(
      guard.canActivate(
        ctx(basic('hyb_H1', 'secret'), { userId: 'u1', deviceId: 'H1' }),
      ),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(ctx(basic('hyb_H1', 'secret'), {}, { deviceId: 'H1' })),
    ).resolves.toBe(true);
  });

  it.each([
    ['no header', undefined, { userId: 'u1', deviceId: 'H1' }],
    [
      'wrong password',
      basic('hyb_H1', 'nope'),
      { userId: 'u1', deviceId: 'H1' },
    ],
    [
      'other device',
      basic('hyb_H1', 'secret'),
      { userId: 'u1', deviceId: 'H2' },
    ],
    [
      'other owner',
      basic('hyb_H1', 'secret'),
      { userId: 'u2', deviceId: 'H1' },
    ],
    [
      'unknown account',
      basic('chg_H1', 'secret'),
      { userId: 'u1', deviceId: 'H1' },
    ],
  ])('rejects: %s', async (_n, auth, params) => {
    await expect(guard.canActivate(ctx(auth, params))).rejects.toThrow();
  });
});

describe('hybrid audit summary', () => {
  it('lists changed keys and commands in Vietnamese', () => {
    expect(
      buildAuditSummary({
        kind: 'hybrid',
        action: 'settings',
        before: 'MODE=EXPORT,PEXP=1500',
        after: 'MODE=LOAD,PEXP=1500,VCUT=42.0',
      }),
    ).toBe('Chế độ: Đẩy lưới → Bám tải; Pin ngắt xả: — → 42.0 V');
    expect(
      buildAuditSummary({
        kind: 'hybrid',
        action: 'command',
        before: null,
        after: 'FAULT_RST',
      }),
    ).toBe('Xóa lỗi');
  });
});

describe('StmFirmwareService for hybrids', () => {
  const q = (v: unknown) => {
    const c: any = { lean: () => c, exec: () => Promise.resolve(v) };
    return c;
  };
  function setup(device: any, images: any[]) {
    const published: any[] = [];
    const updates: any[] = [];
    const stmModel = {
      find: (f: any) =>
        q(
          images.filter(
            (i) =>
              i.product === f.product &&
              i.major === f.major &&
              i.voltageCode === f.voltageCode &&
              i.enabled &&
              f.channel.$in.includes(i.channel),
          ),
        ),
    };
    const hybModel = {
      findOne: () => q(device),
      updateOne: (f: any, u: any) => {
        updates.push([f, u]);
        return q({});
      },
      findOneAndUpdate: (f: any, u: any) => {
        updates.push([f, u]);
        return q({ ...device, ...u.$set });
      },
    };
    const invModel = { findOne: () => q(null) };
    const mqtt = {
      isConnected: () => true,
      publish: (t: string, p: any) => {
        published.push([t, p]);
        return Promise.resolve();
      },
    };
    const beta = { isBeta: () => false };
    const config = { get: (_k: string, d?: unknown) => d };
    const svc = new StmFirmwareService(
      stmModel as any,
      invModel as any,
      hybModel as any,
      mqtt as any,
      beta as any,
      {} as any,
      {} as any,
      config as any,
    );
    return { svc, published, updates };
  }
  const img = (version: string, extra: any = {}) => ({
    _id: version,
    product: 'hybrid',
    channel: 'stable',
    enabled: true,
    major: Number(version.split('.')[0]),
    voltageCode: Number(version.split('.')[1]),
    version,
    url: `https://x/${version}/app.bin`,
    size: 1000,
    crc32: '0x0000000' + version.split('.')[2],
    notes: `Sửa lỗi ${version}`,
    createdAt: new Date('2026-10-01'),
    ...extra,
  });
  const dev = {
    userId: 'u1',
    deviceId: 'H1',
    firmwareVersion: '1.1.0',
    stmFwVersion: '5.4.3',
    stmFwCrc: null,
    stmOta: null,
  };

  it('offers the newest hybrid image of the same chip + voltage, with notes', async () => {
    const { svc } = setup(dev, [
      img('5.4.3'),
      img('5.4.5'),
      img('5.3.9'),
      img('5.4.6', { channel: 'beta' }),
    ]);
    const info = await svc.describeByUserDevice('u1', 'H1', 'hybrid');
    expect(info.target?.version).toBe('5.4.5');
    expect(info.updateAvailable).toBe(true);
    const rel = await svc.releases('hybrid', info, false);
    expect(rel.map((r: any) => [r.version, r.installed, r.isNew])).toEqual([
      ['5.4.5', false, true],
      ['5.4.3', true, false],
    ]);
  });

  it('ESP32 too old for STM FOTA -> no target', async () => {
    const { svc } = setup({ ...dev, firmwareVersion: '1.0.1' }, [img('5.4.5')]);
    const info = await svc.describeByUserDevice('u1', 'H1', 'hybrid');
    expect(info.reason).toBe('esp_firmware_too_old');
    expect(info.minEspVersion).toBe('1.1.0');
  });

  it('trigger publishes on hybrid/{uid}/{id}/stm/update', async () => {
    const { svc, published } = setup(dev, [img('5.4.5')]);
    const r = await svc.trigger('u1', 'H1', { kind: 'hybrid', source: 'web' });
    expect(r.targetVersion).toBe('5.4.5');
    expect(published[0][0]).toBe('hybrid/u1/H1/stm/update');
    expect(published[0][1]).toMatchObject({
      action: 'stm_update',
      version: '5.4.5',
    });
  });

  it('$INFO FW sets the hybrid STM32 version (CRC kept while unchanged)', async () => {
    const { svc, updates } = setup(dev, []);
    await svc.onHybridFrame({
      userId: 'u1',
      deviceId: 'H1',
      data: { type: 'INFO', DEV: 'HINVLF', FW: '5.4.3' },
    });
    expect(updates[0][0]).toMatchObject({ stmFwVersion: { $ne: '5.4.3' } });
    expect(updates[1][1].$set.stmFwVersion).toBe('5.4.3');
    expect(updates[1][1].$set.stmFwCrc).toBeUndefined();
  });
});

describe('hybrid board types (STM32 5.4.20+: Infineon 0x03 / UCC21550 0x04)', () => {
  const q = (v: unknown) => {
    const c: any = { lean: () => c, exec: () => Promise.resolve(v) };
    return c;
  };
  const images = [
    { product: 'hybrid', version: '5.4.21', crc: '0x00000001' },
    { product: 'hybrid-ucc', version: '5.4.21', crc: '0x00000002' },
  ].map((i) => ({
    _id: i.product,
    product: i.product,
    channel: 'stable',
    enabled: true,
    major: 5,
    voltageCode: 4,
    version: i.version,
    url: `https://x/${i.product}/app.bin`,
    size: 1000,
    crc32: i.crc,
  }));
  function svcFor(device: any, updates: any[] = []) {
    const stmModel = {
      find: (f: any) =>
        q(images.filter((i) => i.product === f.product && i.major === f.major)),
    };
    const hybModel = {
      findOne: () => q(device),
      updateOne: (f: any, u: any) => {
        updates.push([f, u]);
        return q({});
      },
    };
    const config = { get: (_k: string, d?: unknown) => d };
    return new StmFirmwareService(
      stmModel as any,
      { findOne: () => q(null) } as any,
      hybModel as any,
      {} as any,
      { isBeta: () => false } as any,
      {} as any,
      {} as any,
      config as any,
    );
  }
  const dev = {
    userId: 'u1',
    deviceId: 'H1',
    firmwareVersion: '1.3.8',
    stmFwVersion: '5.4.20',
  };

  it('picks the image family from $INFO HW (no HW -> Infineon, unknown HW -> none)', async () => {
    expect(stmProductFor('hybrid', 'F303CB-LF-UCC')).toBe('hybrid-ucc');
    expect(stmProductFor('hybrid', 'F303CB-LF')).toBe('hybrid');
    expect(stmProductFor('hybrid', null)).toBe('hybrid');
    // Battery divider 2 x 1M (5.4.40-1m): own images, never the 470k ones.
    expect(stmProductFor('hybrid', 'F303CB-LF-1M')).toBe('hybrid-1m');
    expect(stmProductFor('hybrid', 'f303cb-lf-ucc-1m ')).toBe('hybrid-ucc-1m');
    expect(stmProductFor('hybrid', 'F303CB-LF-XYZ')).toBeNull();
    expect(parseStmVersion('5.4.40-1m')?.version).toBe('5.4.40');
    expect(parseStmVersion('5.4.40-infineon-1m')?.version).toBe('5.4.40');
    expect(stmProductFor('inverter', 'F303CB-LF-UCC')).toBe('inverter');
    const ucc = await svcFor({
      ...dev,
      stmHw: 'F303CB-LF-UCC',
    }).describeByUserDevice('u1', 'H1', 'hybrid');
    expect(ucc.product).toBe('hybrid-ucc');
    expect(ucc.target?.crc32).toBe('0x00000002');
    const inf = await svcFor(dev).describeByUserDevice('u1', 'H1', 'hybrid');
    expect(inf.target?.crc32).toBe('0x00000001');
  });

  it('$INFO HW is stored on the device', async () => {
    const updates: any[] = [];
    await svcFor(dev, updates).onHybridFrame({
      userId: 'u1',
      deviceId: 'H1',
      data: { type: 'INFO', FW: '5.4.21', HW: 'F303CB-LF-UCC' },
    });
    expect(updates[0][0]).toMatchObject({
      deviceId: 'H1',
      stmHw: { $ne: 'F303CB-LF-UCC' },
    });
    expect(updates[0][1]).toEqual({ $set: { stmHw: 'F303CB-LF-UCC' } });
  });

  // Minimal STM32 image: vector table + 16-byte tail ("GTIV", variant,
  // family, product, 0xFF, version 0x00MMmmpp, checksum).
  const image = (product: number | null) => {
    const b = Buffer.alloc(64);
    b.writeUInt32LE(0x20004000, 0);
    b.writeUInt32LE(0x08004009, 4);
    const t = b.length - 16;
    b.writeUInt32LE(0x56495447, t);
    b[t + 4] = 0x04;
    b[t + 5] = 0x03;
    b[t + 6] = product ?? 0xff;
    b[t + 7] = 0xff;
    b.writeUInt32LE((5 << 16) | (4 << 8) | 21, t + 8);
    const w0 = b.readUInt32LE(t);
    const w1 = b.readUInt32LE(t + 4);
    const w2 = b.readUInt32LE(t + 8);
    b.writeUInt32LE(~(w0 + w1 + w2) >>> 0, t + 12);
    return b;
  };
  const parsed = { version: '5.4.21', major: 5, voltageCode: 4 } as any;
  const check = (bin: Buffer, product: string, manifest: any = null) =>
    (svcFor(dev) as any).checkImage(bin, manifest, parsed, product);

  it('refuses an image of the other board type', () => {
    expect(stmImageTailProduct(image(0x04))).toBe(4);
    expect(stmImageTailProduct(image(null))).toBeNull();
    expect(() => check(image(0x03), 'hybrid')).not.toThrow();
    expect(() => check(image(0x04), 'hybrid-ucc')).not.toThrow();
    expect(() => check(image(0x04), 'hybrid')).toThrow(/Wrong board type/);
    expect(() => check(image(0x03), 'hybrid-ucc')).toThrow(/Wrong board type/);
    // Old images without a product code: Infineon only.
    expect(() => check(image(null), 'hybrid')).not.toThrow();
    expect(() => check(image(null), 'hybrid-ucc')).toThrow(/no product code/);
    expect(() =>
      check(image(0x03), 'hybrid', { product: 'hybrid-ucc' }),
    ).toThrow(/app.json says product/);
    expect(() =>
      check(image(0x04), 'hybrid-ucc', { product_code: '0x03' }),
    ).toThrow(/product_code 0x03/);
    // Battery divider 2 x 1M: 0x05 (UCC) / 0x06 (Infineon), never swapped
    // with the 470k images, and the image must carry its code.
    expect(() =>
      check(image(0x05), 'hybrid-ucc-1m', {
        product: 'hybrid-ucc-1m',
        product_code: '0x05',
      }),
    ).not.toThrow();
    expect(() => check(image(0x06), 'hybrid-1m')).not.toThrow();
    expect(() => check(image(0x03), 'hybrid-1m')).toThrow(/Wrong board type/);
    expect(() => check(image(0x06), 'hybrid')).toThrow(/Wrong board type/);
    expect(() => check(image(0x05), 'hybrid-ucc')).toThrow(/Wrong board type/);
    expect(() => check(image(null), 'hybrid-1m')).toThrow(/no product code/);
  });

  it('a board with an unknown HW is offered no image', async () => {
    const info = await svcFor({
      ...dev,
      stmHw: 'F303CB-LF-NEW',
    }).describeByUserDevice('u1', 'H1', 'hybrid');
    expect(info.product).toBeNull();
    expect(info.target).toBeNull();
    expect(info.reason).toBe('no_firmware');
  });
});

describe('battery divider 2 x 1M (STM32 5.4.40-1m)', () => {
  it('is told by $INFO HW, else by VBMAX', () => {
    expect(hybridDivider1M({ info: { HW: 'F303CB-LF-1M' } })).toBe(true);
    expect(hybridDivider1M({ info: { HW: 'F303CB-LF-UCC-1M' } })).toBe(true);
    expect(
      hybridDivider1M({
        info: { HW: 'F303CB-LF-UCC' },
        cfg: { VBMAX: '69.9' },
      }),
    ).toBe(false);
    expect(hybridDivider1M({ cfg: { VBMAX: '145.3' } })).toBe(true);
    expect(hybridDivider1M(null)).toBe(false);
  });
});

describe('IST=HWTEST (STM32 5.4.30)', () => {
  it('read-only only while a recent $TLM says so', () => {
    const now = Date.now();
    expect(
      hybridHwTestActive(
        { tlm: { IST: 'HWTEST' }, tlmAt: new Date(now - 2000) },
        now,
      ),
    ).toBe(true);
    expect(
      hybridHwTestActive(
        { tlm: { IST: 'HWTEST' }, tlmAt: new Date(now - 60_000) },
        now,
      ),
    ).toBe(false);
    expect(
      hybridHwTestActive({ tlm: { IST: 'GRID' }, tlmAt: new Date(now) }, now),
    ).toBe(false);
    expect(hybridHwTestActive(null)).toBe(false);
  });
});

describe('activeHybridNak', () => {
  const at = new Date('2026-10-23T10:00:00Z');
  const t0 = at.getTime();
  const nak = (err: string) => ({ of: 'SET', err, raw: '', at });

  it('BUSY is shown for 2 minutes only', () => {
    expect(activeHybridNak(nak('BUSY'), null, t0 + 60_000)).not.toBeNull();
    expect(activeHybridNak(nak('BUSY'), null, t0 + 3 * 60_000)).toBeNull();
  });

  it('a later $CFG ends any NAK', () => {
    expect(
      activeHybridNak(nak('RANGE'), new Date(t0 + 1000), t0 + 2000),
    ).toBeNull();
    expect(
      activeHybridNak(nak('RANGE'), new Date(t0 - 1000), t0 + 2000),
    ).not.toBeNull();
  });

  it('other errors last 24 h', () => {
    expect(
      activeHybridNak(nak('RANGE'), null, t0 + 23 * 3600_000),
    ).not.toBeNull();
    expect(activeHybridNak(nak('RANGE'), null, t0 + 25 * 3600_000)).toBeNull();
    expect(activeHybridNak(null)).toBeNull();
  });
});

describe('advanced settings (§13)', () => {
  it('builds the $SETADV body: known keys, fixed decimals, SYS first', () => {
    expect(
      parseHybridAdvSet({ vcv: '55', HALL: 'auto', SYS: 24, N: 9 }),
    ).toEqual({ set: 'SYS=24,N=9.00,HALL=AUTO,VCV=55.0', errors: [] });
    expect(parseHybridAdvSet({}).set).toBe('');
    expect(parseHybridAdvSet({ VCUT: 40 }).errors[0].key).toBe('VCUT');
    expect(parseHybridAdvSet({ SYS: 30 }).errors[0].key).toBe('SYS');
    expect(parseHybridAdvSet({ CVB: 'abc' }).errors[0].key).toBe('CVB');
    expect(parseHybridAdvSet({ FACT: 1, VCV: 55 }).errors[0].key).toBe('FACT');
    expect(parseHybridAdvSet({ FACT: '1' }).set).toBe('FACT=1');
  });

  function settingSvc() {
    const sent: any[] = [];
    const events: any[] = [];
    const mqtt = {
      emitHybridAdv: (_u: string, _d: string, p: any) => {
        sent.push(p);
        return Promise.resolve();
      },
    };
    const svc = new HybridSettingService(
      {} as any,
      mqtt as any,
      { emit: (_n: string, e: any) => events.push(e) } as any,
    );
    return { svc, sent, events };
  }

  it('sends the password to the device only, never to the audit log', async () => {
    const { svc, sent, events } = settingSvc();
    await svc.advSet('u', 'H', 'ab12', { VCV: 55 });
    expect(sent).toEqual([{ cmd: 'SETADV', pw: 'ab12', set: 'VCV=55.0' }]);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('ab12');
    expect(buildAuditSummary(events[0])).toBe(
      'Cài đặt nâng cao: Áp sạc 55.0 V',
    );
    // Password only (unlock the menu): sent, not audited.
    await svc.advSet('u', 'H', 'ab12', undefined);
    expect(sent[1]).toEqual({ cmd: 'SETADV', pw: 'ab12', set: '' });
    expect(events).toHaveLength(1);
  });

  it('rejects a password that would break the frame', async () => {
    const { svc, sent } = settingSvc();
    for (const pw of ['', '12,VCV=1', 'a=b', 'x'.repeat(17), 12]) {
      await expect(svc.advSet('u', 'H', pw, {})).rejects.toThrow();
    }
    expect(sent).toEqual([]);
  });

  it('stores $ADV, the SETADV result (not as lastNak) and a GET,ADV refusal', async () => {
    const sets: any[] = [];
    const unsets: any[] = [];
    const model = {
      findOne: () => ({
        select: () => ({
          lean: () => ({
            exec: () => Promise.resolve({ info: { FW: '5.4.10' } }),
          }),
        }),
      }),
      updateOne: (_f: unknown, u: any) => {
        sets.push(u.$set);
        unsets.push(u.$unset);
        return { exec: () => Promise.resolve({}) };
      },
    };
    const svc = new HybridDataService(model as any, {} as any);
    const send = (raw: string) =>
      svc.onData({ userId: 'u', deviceId: 'H', data: { raw } });
    send('$ADV,SYS=48,FHZ=50,VCV=56.5,MVB=51.23*74');
    send('$ACK,SETADV*A5');
    send('$NAK,SETADV,ERR=RANGE,KEY=VCV*72');
    send('$NAK,GET,ERR=UNSUP*4B');
    await new Promise((r) => setTimeout(r, 10));
    expect(sets[0].adv).toEqual({
      SYS: '48',
      FHZ: '50',
      VCV: '56.5',
      MVB: '51.23',
    });
    expect(unsets[0]).toEqual({ advUnsupportedFw: '' });
    expect(sets[1].advResult).toMatchObject({ ok: true });
    expect(sets[2].advResult).toMatchObject({
      ok: false,
      err: 'RANGE',
      key: 'VCV',
    });
    expect(sets[2].lastNak).toBeUndefined();
    expect(sets[3].advUnsupportedFw).toBe('5.4.10');
  });

  it('advanced(): unsupported only for the FW that refused; stale result hidden', async () => {
    const doc: any = {
      info: { FW: '5.4.10' },
      advUnsupportedFw: '5.4.10',
      advRequestAt: new Date(2000),
      advResult: { ok: false, err: 'PW', at: new Date(1000) },
    };
    const model = {
      findOne: () => ({
        select: () => ({ lean: () => ({ exec: () => Promise.resolve(doc) }) }),
      }),
    };
    const svc = new HybridDataService(model as any, {} as any);
    let r = await svc.advanced('u', 'H');
    expect(r.supported).toBe(false);
    expect(r.result).toBeNull(); // older than the request: still on its way
    doc.info.FW = '5.4.12';
    doc.advResult.at = new Date(3000);
    r = await svc.advanced('u', 'H');
    expect(r.supported).toBe(true);
    expect(r.result).toMatchObject({ err: 'PW' });
  });

  it('app / CMS accounts never read device command topics', async () => {
    for (const kind of ['app', 'cms']) {
      const model = {
        findOne: () =>
          chain({
            _id: 'c',
            userId: 'u1',
            kind,
            mqttUsername: `${kind}_u1`,
            isActive: true,
          }),
      };
      const svc = new MqttAuthService(
        model as any,
        { get: (_k: string, d?: unknown) => d } as any,
      );
      expect(
        await svc.checkAcl(`${kind}_u1`, 'hybrid/u1/H1/cmd/action', 'read'),
      ).toBe(false);
      expect(
        await svc.checkAcl(`${kind}_u1`, 'inverter/u1/D/cmd/grid-tie', 'read'),
      ).toBe(false);
      expect(
        await svc.checkAcl(`${kind}_u1`, 'hybrid/u1/H1/data', 'read'),
      ).toBe(true);
    }
  });
});

describe('STM32 5.4.37 PMAX / PCMAX cap by SYS', () => {
  it('caps 6000 × min(SYS/48, 1)', () => {
    expect(hybridPowerCap(12)).toBe(1500);
    expect(hybridPowerCap(24)).toBe(3000);
    expect(hybridPowerCap(36)).toBe(4500);
    expect(hybridPowerCap(48)).toBe(6000);
    expect(hybridPowerCap(60)).toBe(6000);
    expect(hybridPowerCap(undefined)).toBe(6000);
  });

  it('rejects PMAX above the cap of a 24 V system', () => {
    const r = mergeHybridConfig(
      { PMAX: 2000, PEXP: 500 },
      { PMAX: 3500 },
      { sys: 24 },
    );
    expect(r.errors.map((e) => e.key)).toContain('PMAX');
    const ok = mergeHybridConfig(
      { PMAX: 2000, PEXP: 500 },
      { PMAX: 3000 },
      { sys: 24 },
    );
    expect(ok.errors).toEqual([]);
  });
});

describe('STM32 5.4.43: PMAXOG and MODE=LOADHOLD', () => {
  const cfg = { MODE: 'LOAD', PEXP: '1500', PMAX: '4000', PMAXOG: '3500' };

  it('compares firmware number by number', () => {
    expect(stmFwAtLeast('5.4.43', '5.4.43')).toBe(true);
    expect(stmFwAtLeast('5.4.43-1m', '5.4.43')).toBe(true);
    expect(stmFwAtLeast('5.4.9', '5.4.43')).toBe(false);
    expect(stmFwAtLeast('5.10.0', '5.4.43')).toBe(true);
    expect(stmFwAtLeast(null, '5.4.43')).toBeNull();
  });

  it('PMAX and PMAXOG are independent; only PMAX drags PEXP', () => {
    const base = hybridConfigFromCfg(cfg);
    expect(base.PMAXOG).toBe(3500);
    expect(mergeHybridConfig(base, { PMAXOG: 800 }, {}).changes).toEqual({
      PMAXOG: 800,
    });
    expect(mergeHybridConfig(base, { PMAX: 1000 }, {}).changes).toEqual({
      PMAX: 1000,
      PEXP: 1000,
    });
    expect(hybridSetBody({ PMAXOG: 800, MODE: 'LOADHOLD' })).toBe(
      'MODE=LOADHOLD,PMAXOG=800',
    );
    expect(hybridPendingKeys({ PMAXOG: 800 }, cfg)).toEqual(['PMAXOG']);
  });

  it('PMAXOG range follows the battery system', () => {
    const at = (PMAXOG: number, sys?: number) =>
      mergeHybridConfig({}, { PMAXOG }, { sys }).errors.map((e) => e.key);
    expect(at(6000, 48)).toEqual([]);
    expect(at(3500, 24)).toEqual(['PMAXOG']);
    expect(at(499)).toEqual(['PMAXOG']);
  });

  it('never sends PMAXOG / LOADHOLD to an older machine', () => {
    const old = { MODE: 'LOAD', PMAX: '4000' };
    const keys = (r: { key: string }[]) => r.map((e) => e.key);
    expect(keys(hybridUnsupported({ PMAXOG: 800 }, old, '5.4.41'))).toEqual([
      'PMAXOG',
    ]);
    expect(keys(hybridUnsupported({ PMAXOG: 800 }, null, null))).toEqual([
      'PMAXOG',
    ]);
    expect(
      keys(hybridUnsupported({ MODE: 'LOADHOLD' }, old, '5.4.42')),
    ).toEqual(['MODE']);
    expect(
      hybridUnsupported({ PMAXOG: 800, MODE: 'LOADHOLD' }, cfg, '5.4.43'),
    ).toEqual([]);
    expect(hybridUnsupported({ PMAX: 800 }, old, '5.4.41')).toEqual([]);
  });
});

describe('hybrid energy chart bars', () => {
  const days = [
    { day: '2026-02-03', edis: 1000, echg: 500, eimp: 200, eexp: 0 },
    { day: '2026-02-28', edis: 10, echg: 0, eimp: 0, eexp: 5 },
    { day: '2026-03-01', edis: 7, echg: 0, eimp: 0, eexp: 0 },
  ];
  it('one bar per day of the month, zeros filled', () => {
    const b = hybridEnergyBars(days, 2026, 2);
    expect(b).toHaveLength(28);
    expect(b[2]).toEqual({
      key: '2026-02-03',
      edis: 1000,
      echg: 500,
      eimp: 200,
      eexp: 0,
    });
    expect(b[0].edis).toBe(0);
  });
  it('one bar per month of the year', () => {
    const b = hybridEnergyBars(days, 2026);
    expect(b).toHaveLength(12);
    expect(b[1]).toEqual({
      key: '2026-02',
      edis: 1010,
      echg: 500,
      eimp: 200,
      eexp: 5,
    });
    expect(b[2].edis).toBe(7);
  });
});
