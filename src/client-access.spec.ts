import * as crypto from 'crypto';
import {
  ClientAccessService,
  deviceIdIn,
  isOwnClient,
} from './services/client-access.service';
import { MqttAuthService } from './services/mqtt-auth.service';
import { MqttAuthController } from './controllers/mqtt-auth.controller';

/** Chainable query returning v. */
const q = (v: any) => {
  const o: any = {
    lean: () => o,
    select: () => o,
    sort: () => o,
    limit: () => o,
    exec: () => Promise.resolve(v),
  };
  return o;
};

function world() {
  const rows: any[] = [];
  const settings: any = {};
  let down = false;
  const same = (r: any, f: any) =>
    r.channel === f.channel && r.client === f.client && r.userId === f.userId;
  const clients = {
    find: (f?: any) => {
      if (down) throw new Error('db down');
      return q(rows.filter((r) => !f || r.decision !== 'default'));
    },
    updateOne: (f: any, u: any, o?: any) => {
      let r = rows.find((x) => same(x, f));
      const matchedCount = r ? 1 : 0;
      if (!r && o?.upsert) {
        r = {
          _id: crypto.randomBytes(12).toString('hex'),
          ...f,
          ...u.$setOnInsert,
        };
        rows.push(r);
      }
      if (r) Object.assign(r, u.$set);
      return q({ matchedCount });
    },
    findByIdAndUpdate: (id: string, u: any) => {
      const r = rows.find((x) => x._id === id);
      if (r) Object.assign(r, u.$set);
      return q(r ?? null);
    },
  };
  const settingsModel = {
    findOne: () => q(settings.key ? settings : null),
    updateOne: (f: any, u: any) => {
      Object.assign(settings, f, u.$set);
      return q({});
    },
  };
  const emails = {
    withOwners: (r: any[]) =>
      Promise.resolve(r.map((x) => ({ ...x, ownerEmail: null }))),
  };
  const make = () =>
    new ClientAccessService(
      clients as any,
      settingsModel as any,
      emails as any,
    );
  return { rows, settings, make, setDown: (v: boolean) => (down = v) };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

const TOPIC = 'hybrid/u1/HybridControl0029/data';

describe('own clients', () => {
  it('app and web are ours, a display is not', () => {
    expect(isOwnClient('mqtt', 'flutter_inverter_1798')).toBe(true);
    expect(isOwnClient('mqtt', 'web_ab12cd34')).toBe(true);
    expect(isOwnClient('mqtt', 'display-a89be8')).toBe(false);
    expect(isOwnClient('api', 'Dart/3.11 (dart:io)')).toBe(true);
    expect(isOwnClient('api', 'Mozilla/5.0 (iPhone)')).toBe(true);
    expect(isOwnClient('api', 'ESP32 HTTP Client/1.0')).toBe(false);
  });

  it('finds the device id', () => {
    expect(deviceIdIn('mqtt', TOPIC)).toBe('HybridControl0029');
    expect(deviceIdIn('mqtt', 'hybrid/u1/#')).toBeNull();
    expect(
      deviceIdIn('api', '/api/user/hybrids/HybridControl0029/energy'),
    ).toBe('HybridControl0029');
    expect(deviceIdIn('api', '/api/user/mqtt-credentials')).toBeNull();
  });
});

describe('ClientAccessService', () => {
  it('default: lists the unknown client and refuses nothing', async () => {
    const w = world();
    const s = w.make();
    await s.refresh();
    expect(s.allows('mqtt', 'display-a89be8', 'u1', TOPIC)).toBe(true);
    expect(s.allows('mqtt', 'web_12', 'u1', TOPIC)).toBe(true);
    await tick();
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]).toMatchObject({
      client: 'display-a89be8',
      lastDeviceId: 'HybridControl0029',
      decision: 'default',
    });
  });

  it('blocking one client leaves the others and other accounts alone', async () => {
    const w = world();
    const s = w.make();
    s.allows('mqtt', 'display-a89be8', 'u1', TOPIC);
    await tick();
    const res = await s.adminDecide(w.rows[0]._id, 'block', 'admin');
    expect(res.clients[0].blocked).toBe(true);
    expect(s.allows('mqtt', 'display-a89be8', 'u1', TOPIC)).toBe(false);
    expect(s.allows('mqtt', 'display-a89be8', 'u2', TOPIC)).toBe(true);
    expect(s.allows('mqtt', 'flutter_inverter_1', 'u1', TOPIC)).toBe(true);
    // Another PM2 instance picks it up on its next refresh, and undo works.
    const other = w.make();
    await other.refresh();
    expect(other.allows('mqtt', 'display-a89be8', 'u1', TOPIC)).toBe(false);
    await s.adminDecide(w.rows[0]._id, 'default', 'admin');
    expect(s.allows('mqtt', 'display-a89be8', 'u1', TOPIC)).toBe(true);
  });

  it('mode block: all unknown clients, except allowed ones and ours', async () => {
    const w = world();
    const s = w.make();
    s.allows('api', 'ESP32 HTTP Client/1.0', 'u1');
    await tick();
    await s.adminSetMode('block', 'admin');
    expect(s.allows('api', 'ESP32 HTTP Client/1.0', 'u1')).toBe(false);
    expect(s.allows('api', undefined, 'u1')).toBe(false);
    expect(s.allows('api', 'Mozilla/5.0', 'u1')).toBe(true);
    expect(s.allows('api', 'Dart/3.4 (dart:io)', 'u1')).toBe(true);
    await s.adminDecide(w.rows[0]._id, 'allow', 'admin');
    expect(s.allows('api', 'ESP32 HTTP Client/1.0', 'u1')).toBe(true);
    await s.adminSetMode('watch', 'admin');
    expect(s.allows('api', undefined, 'u1')).toBe(true);
  });

  it('broker sends no client id: never refused, not even in mode block', async () => {
    const w = world();
    const s = w.make();
    await s.adminSetMode('block', 'admin');
    expect(s.allows('mqtt', undefined, 'u1', TOPIC)).toBe(true);
    expect((await s.adminList()).mqttNamesSeenAt).toBeNull();
  });

  it('database down: keeps the last decisions', async () => {
    const w = world();
    const s = w.make();
    await s.adminSetMode('block', 'admin');
    w.setDown(true);
    await s.refresh();
    expect(s.allows('mqtt', 'display-1', 'u1', TOPIC)).toBe(false);
  });

  it('random names cannot fill the database', async () => {
    const w = world();
    const s = w.make();
    for (let i = 0; i < 100; i++) s.allows('mqtt', `rnd-${i}`, 'u1', TOPIC);
    await tick();
    expect(w.rows.length).toBeLessThanOrEqual(20);
  });

  it('rejects bad values', async () => {
    const s = world().make();
    await expect(s.adminSetMode('x', null)).rejects.toThrow();
    await expect(s.adminDecide('x', 'block', null)).rejects.toThrow();
    await expect(s.adminDecide('x', 'nope', null)).rejects.toThrow();
  });
});

describe('MQTT ACL', () => {
  const cred = (kind: string, extra = {}) => ({
    _id: '1',
    userId: 'u1',
    kind,
    mqttUsername: `${kind}_x`,
    isActive: true,
    ...extra,
  });
  const ctl = (c: any, access: ClientAccessService) =>
    new MqttAuthController(
      new MqttAuthService(
        { findOne: () => q(c) } as any,
        { get: (_k: string, d?: unknown) => d } as any,
        undefined,
        undefined,
        access,
      ),
    );

  it('refuses the blocked display; app, web and the machine keep working', async () => {
    const access = world().make();
    await access.adminSetMode('block', 'admin');
    const acl = (c: any, clientid: string, acc = 1, topic = TOPIC) =>
      ctl(c, access).checkAcl({
        username: c.mqttUsername,
        topic,
        acc,
        clientid,
      });
    const app = cred('app');
    await expect(acl(app, 'display-a89be8')).rejects.toThrow('Forbidden');
    await expect(acl(app, 'display-a89be8', 4)).rejects.toThrow('Forbidden');
    await expect(acl(app, 'flutter_inverter_1')).resolves.toEqual({ ok: true });
    await expect(acl(app, 'web_1')).resolves.toEqual({ ok: true });
    const machine = cred('hybrid', { deviceId: 'HybridControl0029' });
    await expect(acl(machine, 'esp32-AA:BB', 2)).resolves.toEqual({ ok: true });
    await expect(acl(cred('cms'), 'cms-hybrid-1')).resolves.toEqual({
      ok: true,
    });
  });
});
