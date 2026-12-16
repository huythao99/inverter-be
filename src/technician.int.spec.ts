/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import { Test } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Model, connect } from 'mongoose';
import { DevicesModule } from './modules/devices.module';
import {
  Technician,
  TechnicianDevice,
  TechnicianDeviceSchema,
  TechnicianSchema,
} from './models/technician.schema';
import { Device } from './models/device.schema';
import {
  InverterData,
  InverterDataSchema,
} from './models/inverter-data.schema';
import { ChargerData, ChargerDataSchema } from './models/charger-data.schema';
import { HybridData, HybridDataSchema } from './models/hybrid-data.schema';
import { TechnicianService } from './services/technician.service';
import { UserEmailService } from './services/user-email.service';

// Needs a real MongoDB:
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/technician_test npx jest technician.int
// Skipped otherwise. The database is dropped first.
const URI = process.env.MONGO_TEST_URI;
jest.setTimeout(30000);

(URI ? describe : describe.skip)('technician role (real MongoDB)', () => {
  let mod: any;
  let svc: TechnicianService;
  let devices: Model<any>;
  let id: string;
  const emails = {
    uidForEmail: jest.fn(async (e: string) =>
      e === 'tech@x.com' ? 'TECH' : e === 'd@x.com' ? 'D' : null,
    ),
    ownersOf: jest.fn(
      async (uids: string[]) =>
        new Map(
          uids.map((u) => [
            u,
            {
              email: `${u.toLowerCase()}@x.com`,
              displayName: null,
              phoneNumber: null,
            },
          ]),
        ),
    ),
  };

  beforeAll(async () => {
    const c = await connect(URI!);
    await c.connection.db!.dropDatabase();
    await c.disconnect();
    mod = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(URI!),
        DevicesModule,
        MongooseModule.forFeature([
          { name: Technician.name, schema: TechnicianSchema },
          { name: TechnicianDevice.name, schema: TechnicianDeviceSchema },
          { name: InverterData.name, schema: InverterDataSchema },
          { name: ChargerData.name, schema: ChargerDataSchema },
          { name: HybridData.name, schema: HybridDataSchema },
        ]),
      ],
      providers: [
        TechnicianService,
        { provide: UserEmailService, useValue: emails },
      ],
    }).compile();
    await mod.init();
    svc = mod.get(TechnicianService);
    devices = mod.get(getModelToken(Device.name));
    await devices.syncIndexes();
    await mod.get(getModelToken(TechnicianDevice.name)).syncIndexes();
    await devices.create([
      {
        userId: 'A',
        deviceId: 'GTIControl1380',
        kind: 'inverter',
        deviceName: 'Nhà A',
      },
      {
        userId: 'B',
        deviceId: 'GTIControl1381',
        kind: 'inverter',
        deviceName: 'Nhà B',
      },
      {
        userId: 'A',
        deviceId: 'HybridControl0016',
        kind: 'hybrid',
        deviceName: 'H16',
      },
      {
        userId: 'C',
        deviceId: 'HybridControl0016',
        kind: 'hybrid',
        deviceName: 'H16 C',
      },
      {
        userId: 'D',
        deviceId: 'GTIControl9999',
        kind: 'inverter',
        deviceName: 'not mine',
      },
    ]);
  });
  afterAll(async () => mod?.close());

  it('CMS gives the role by email', async () => {
    const t = await svc.adminCreate(
      { email: 'Tech@x.com', name: 'Đại lý A', phone: '0900', maxDevices: 5 },
      'admin',
    );
    expect(t).toMatchObject({
      uid: 'TECH',
      level: 'control',
      maxDevices: 5,
      used: 0,
    });
    id = t.id;
    await expect(
      svc.adminCreate({ email: 'tech@x.com' }, 'admin'),
    ).rejects.toThrow('đã là kỹ thuật viên');
    await expect(
      svc.adminCreate({ email: 'nobody@x.com' }, 'admin'),
    ).rejects.toThrow('Không có tài khoản');
    expect(await svc.me('TECH')).toMatchObject({ technician: true, used: 0 });
    expect(await svc.me('A')).toEqual({ technician: false });
  });

  it('assigns by range / list without asking the customers; quota', async () => {
    const r = await svc.adminAddDevices(
      id,
      { ids: 'GTIControl1380-1382 HybridControl0016', note: 'HĐ 12' },
      'admin',
    );
    expect(r).toEqual({
      added: 4,
      existing: 0,
      ownerChanged: 0,
      notInstalledYet: ['GTIControl1382'],
      notOwnedBy: [],
      // Two accounts have this id: the CMS asks for the owner.
      sharedIds: ['HybridControl0016'],
      ownerUid: null,
      invalid: [],
    });
    await expect(
      svc.adminAddDevices(id, { ids: 'GTIControl2000-2001' }, 'admin'),
    ).rejects.toThrow('Vượt hạn mức');
    const again = await svc.adminAddDevices(
      id,
      { ids: 'GTIControl1380' },
      'admin',
    );
    expect(again).toMatchObject({ added: 0, existing: 1 });
  });

  it('access: assigned device of any owner; not others', async () => {
    expect(await svc.access('TECH', 'A', 'inverter', 'GTIControl1380')).toBe(
      'control',
    );
    expect(await svc.access('TECH', 'B', 'inverter', 'GTIControl1381')).toBe(
      'control',
    );
    expect(await svc.access('TECH', 'C', 'hybrid', 'HybridControl0016')).toBe(
      'control',
    );
    expect(
      await svc.access('TECH', 'A', 'inverter', 'GTIControl1381'),
    ).toBeNull(); // not A's
    expect(
      await svc.access('TECH', 'D', 'inverter', 'GTIControl9999'),
    ).toBeNull();
    // A device sold earlier, added to an account later: works from then on.
    await devices.create({
      userId: 'E',
      deviceId: 'GTIControl1382',
      kind: 'inverter',
      deviceName: 'Nhà E',
    });
    expect(await svc.access('TECH', 'E', 'inverter', 'GTIControl1382')).toBe(
      'control',
    );
  });

  it('list, MQTT, customer view', async () => {
    const list = await svc.devices('TECH');
    expect(list.items.map((d) => `${d.deviceId}/${d.ownerUid}`).sort()).toEqual(
      [
        'GTIControl1380/A',
        'GTIControl1381/B',
        'GTIControl1382/E',
        'HybridControl0016/A',
        'HybridControl0016/C',
      ],
    );
    expect(await svc.mqttPrefixesFor('TECH')).toEqual(
      expect.arrayContaining([
        'inverter/A/GTIControl1380/',
        'hybrid/C/HybridControl0016/',
      ]),
    );
    expect(await svc.ofOwner('A')).toEqual([
      expect.objectContaining({
        name: 'Đại lý A',
        phone: '0900',
        devices: expect.arrayContaining([
          { deviceId: 'GTIControl1380', kind: 'inverter' },
        ]),
      }),
    ]);
    expect(await svc.ofOwner('D')).toEqual([]);
  });

  it("owner set: only that account's unit with a shared id", async () => {
    await expect(
      svc.adminAddDevices(
        id,
        { ids: 'HybridControl0016', owner: 'nobody@x.com' },
        'admin',
      ),
    ).rejects.toThrow('Không có tài khoản');
    await expect(
      svc.adminAddDevices(
        id,
        { ids: 'HybridControl0016', owner: 'a b' },
        'admin',
      ),
    ).rejects.toThrow('userId');
    await devices.create({
      userId: 'C_uid1',
      deviceId: 'HybridControl0016',
      kind: 'hybrid',
      deviceName: 'H16 C1',
    });
    const r = await svc.adminAddDevices(
      id,
      { ids: 'HybridControl0016 GTIControl1381', owner: 'C_uid1' },
      'admin',
    );
    // 0016 narrowed; 1381 is B's, not this owner's.
    expect(r).toMatchObject({
      added: 0,
      existing: 0,
      ownerChanged: 2,
      notOwnedBy: ['GTIControl1381'],
    });
    await svc.adminAddDevices(
      id,
      { ids: 'GTIControl1381', owner: 'B_uid1' },
      'admin',
    );
    expect(
      await svc.access('TECH', 'C_uid1', 'hybrid', 'HybridControl0016'),
    ).toBe('control');
    expect(
      await svc.access('TECH', 'A', 'hybrid', 'HybridControl0016'),
    ).toBeNull();
    expect(
      await svc.access('TECH', 'C', 'hybrid', 'HybridControl0016'),
    ).toBeNull();
    expect(
      await svc.access('TECH', 'B', 'inverter', 'GTIControl1381'),
    ).toBeNull();
    const list = await svc.devices('TECH');
    expect(
      list.items
        .filter((d) => d.deviceId === 'HybridControl0016')
        .map((d) => d.ownerUid),
    ).toEqual(['C_uid1']);
    // Owner set but that account has no such unit: one row, owner shown.
    const g1381 = list.items.filter((d) => d.deviceId === 'GTIControl1381');
    expect(g1381).toEqual([
      expect.objectContaining({ ownerUid: null, assignedOwnerUid: 'B_uid1' }),
    ]);
    svc['mqttCache'].clear();
    const mqtt = await svc.mqttPrefixesFor('TECH');
    expect(mqtt).toContain('hybrid/C_uid1/HybridControl0016/');
    expect(mqtt).not.toContain('hybrid/A/HybridControl0016/');
    expect(await svc.ofOwner('A')).toEqual([
      expect.objectContaining({
        devices: [{ deviceId: 'GTIControl1380', kind: 'inverter' }],
      }),
    ]);
    // Re-adding without an owner keeps the owner already set.
    const again = await svc.adminAddDevices(
      id,
      { ids: 'HybridControl0016' },
      'admin',
    );
    expect(again).toMatchObject({ existing: 1, ownerChanged: 0 });
    expect(
      await svc.access('TECH', 'A', 'hybrid', 'HybridControl0016'),
    ).toBeNull();
  });

  it("technician adds a customer's device itself", async () => {
    const add = (b: Record<string, unknown>) =>
      svc.selfAdd('TECH', 'tech@x.com', b);
    await expect(svc.selfAdd('NOPE', null, {})).rejects.toThrow(
      'không phải kỹ thuật viên',
    );
    await expect(
      add({ deviceId: '', kind: 'inverter', email: 'd@x.com' }),
    ).rejects.toThrow('Mã thiết bị');
    await expect(
      add({ deviceId: 'GTIControl9999', kind: 'abc', email: 'd@x.com' }),
    ).rejects.toThrow('loại');
    await expect(
      add({ deviceId: 'GTIControl9999', kind: 'inverter', email: 'd' }),
    ).rejects.toThrow('Email');
    // Wrong kind / unknown email: same answer.
    await expect(
      add({ deviceId: 'GTIControl9999', kind: 'hybrid', email: 'd@x.com' }),
    ).rejects.toThrow('Không thấy thiết bị');
    await expect(
      add({ deviceId: 'GTIControl9999', kind: 'inverter', email: 'zz@x.com' }),
    ).rejects.toThrow('Không thấy thiết bị');
    expect(
      await svc.access('TECH', 'D', 'inverter', 'GTIControl9999'),
    ).toBeNull();
    const r = await add({
      deviceId: ' GTIControl9999 ',
      kind: 'inverter',
      email: 'D@x.com',
    });
    expect(r).toEqual({
      added: true,
      deviceId: 'GTIControl9999',
      kind: 'inverter',
      ownerEmail: 'd@x.com',
    });
    expect(await svc.access('TECH', 'D', 'inverter', 'GTIControl9999')).toBe(
      'control',
    );
    expect(
      (
        await add({
          deviceId: 'GTIControl9999',
          kind: 'inverter',
          email: 'd@x.com',
        })
      ).added,
    ).toBe(false);
    // Already assigned for another account.
    await devices.create({
      userId: 'D',
      deviceId: 'HybridControl0016',
      kind: 'hybrid',
      deviceName: 'H16 D',
    });
    await expect(
      add({ deviceId: 'HybridControl0016', kind: 'hybrid', email: 'd@x.com' }),
    ).rejects.toThrow('tài khoản khác');
    // Quota 5: 1380, 1381, 1382, 0016, 9999.
    await devices.create({
      userId: 'D',
      deviceId: 'GTIControl8888',
      kind: 'inverter',
      deviceName: '8888',
    });
    await expect(
      add({ deviceId: 'GTIControl8888', kind: 'inverter', email: 'd@x.com' }),
    ).rejects.toThrow('hạn mức');
  });

  it('list shows online / fault of each device', async () => {
    await mod.get(getModelToken(HybridData.name)).create({
      userId: 'C_uid1',
      deviceId: 'HybridControl0016',
      lastSeenAt: new Date(),
      tlm: { FLT: '4', LOCK: '1' },
    });
    // Raw insert: timestamps would overwrite updatedAt.
    await mod.get(getModelToken(InverterData.name)).collection.insertOne({
      userId: 'A',
      deviceId: 'GTIControl1380',
      value: 'x',
      totalACapacity: 0,
      totalA2Capacity: 0,
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });
    const items = (await svc.devices('TECH')).items;
    const h = items.find((d) => d.deviceId === 'HybridControl0016')!;
    expect(h).toMatchObject({ online: true, fault: '4', locked: true });
    const g = items.find((d) => d.deviceId === 'GTIControl1380')!;
    expect(g).toMatchObject({ online: false, fault: null });
    expect(g.lastSeenAt).toBeInstanceOf(Date);
    const none = items.find((d) => d.deviceId === 'GTIControl1381')!;
    expect(none.online).toBeNull();
  });

  it('view level, suspend, remove one, remove role', async () => {
    await svc.adminUpdate(id, { level: 'view' });
    expect(await svc.access('TECH', 'A', 'inverter', 'GTIControl1380')).toBe(
      'view',
    );
    await svc.adminUpdate(id, { active: false });
    expect(
      await svc.access('TECH', 'A', 'inverter', 'GTIControl1380'),
    ).toBeNull();
    expect(await svc.ofOwner('A')).toEqual([]);
    await svc.adminUpdate(id, { active: true, level: 'control' });
    const items = await svc.adminDevices(id);
    const one = items.find((d) => d.deviceId === 'GTIControl1381')!;
    await svc.adminRemoveDevice(one.assignmentId);
    expect(
      await svc.access('TECH', 'B', 'inverter', 'GTIControl1381'),
    ).toBeNull();
    const r = await svc.adminRemove(id);
    expect(r).toEqual({ removed: true, devices: 4 });
    expect(await svc.me('TECH')).toEqual({ technician: false });
  });
});
