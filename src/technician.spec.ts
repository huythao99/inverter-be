/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment */
import {
  Controller,
  Delete,
  Get,
  INestApplication,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassportModule, PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-custom';
import * as request from 'supertest';
import { FirebaseAuthGuard } from './auth/guards/firebase-auth.guard';
import { CurrentFirebaseUser } from './auth/decorators/firebase-user.decorator';
import {
  TechnicianService,
  parseDeviceIds,
  parseTechnicianPath,
} from './services/technician.service';
import { auditCtx } from './utils/audit-context';

describe('parseTechnicianPath', () => {
  it('any GET of a device, all three kinds', () => {
    expect(
      parseTechnicianPath('GET', '/api/user/devices/GTI1/data/latest'),
    ).toEqual({
      kind: 'inverter',
      deviceId: 'GTI1',
      write: false,
    });
    expect(parseTechnicianPath('GET', '/api/user/chargers/C1')).toMatchObject({
      kind: 'charger',
    });
    expect(
      parseTechnicianPath('GET', '/api/user/hybrids/H1/energy'),
    ).toMatchObject({ kind: 'hybrid' });
  });
  it('changes only on the allowed routes', () => {
    for (const p of [
      'PATCH /api/user/devices/GTI1/settings',
      'PATCH /api/user/devices/GTI1/schedule',
      'PATCH /api/user/devices/GTI1/grid-tie',
      'POST /api/user/devices/GTI1/restart',
      'POST /api/user/devices/GTI1/firmware/update',
      'POST /api/user/hybrids/H1/command',
      'POST /api/user/hybrids/H1/advanced',
      'POST /api/user/hybrids/H1/hwtest',
      'POST /api/user/hybrids/H1/stm/update',
      'PATCH /api/user/chargers/C1/settings',
    ]) {
      const [m, path] = p.split(' ');
      expect(parseTechnicianPath(m, path)).toMatchObject({ write: true });
    }
    for (const p of [
      'DELETE /api/user/devices/GTI1',
      'PATCH /api/user/devices/GTI1',
      'PATCH /api/user/devices/GTI1/description',
      'DELETE /api/user/devices/GTI1/monthly-totals',
      'DELETE /api/user/hybrids/H1',
      'POST /api/user/hybrids/claim',
      'POST /api/user/share-groups',
      'GET /api/user/mqtt-credentials',
    ]) {
      const [m, path] = p.split(' ');
      expect(parseTechnicianPath(m, path)).toBeNull();
    }
  });
});

describe('parseDeviceIds', () => {
  it('lists, ranges (keeping zero padding), duplicates, junk', () => {
    expect(
      parseDeviceIds('GTIControl1380-1382, HybridControl0016\nGTIControl1381'),
    ).toEqual({
      ids: [
        'GTIControl1380',
        'GTIControl1381',
        'GTIControl1382',
        'HybridControl0016',
      ],
      invalid: [],
    });
    expect(parseDeviceIds('HybridControl0009-HybridControl0011').ids).toEqual([
      'HybridControl0009',
      'HybridControl0010',
      'HybridControl0011',
    ]);
    expect(parseDeviceIds('GTIControl5-3 A-B x@y').invalid).toEqual([
      'GTIControl5-3',
      'A-B',
      'x@y',
    ]);
    expect(() => parseDeviceIds('GTIControl1-999 GTIControl1000-1999')).toThrow(
      'Tối đa',
    );
  });
});

// Fake "firebase" strategy: Bearer <uid>[:email]
class FakeFirebase extends PassportStrategy(Strategy, 'firebase') {
  validate(req: any) {
    const h: string = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) throw new UnauthorizedException('no token');
    const [uid, email] = h.slice(7).split(':');
    return { uid, email, emailVerified: !!email };
  }
}

@Controller('api/user')
@UseGuards(FirebaseAuthGuard)
class DummyController {
  @Get('devices/:id/data/latest')
  latest(@CurrentFirebaseUser() u: any) {
    return { uid: u.uid, technicianUid: u.technicianUid ?? null };
  }
  @Patch('devices/:id/settings')
  write(@CurrentFirebaseUser() u: any, @Req() req: any) {
    const ctx = auditCtx(req, { actor: u.uid, actorLabel: u.email ?? null });
    return { wrote: u.uid, actor: ctx.actor, label: ctx.actorLabel };
  }
  @Delete('devices/:id')
  remove(@CurrentFirebaseUser() u: any) {
    return { removed: u.uid };
  }
  @Post('hybrids/:id/command')
  command(@CurrentFirebaseUser() u: any) {
    return { cmd: u.uid };
  }
}

describe('FirebaseAuthGuard technician role', () => {
  let app: INestApplication;
  // TECH: control on OWNER's GTI1, view on OWNER's H1.
  const technicians = {
    access: jest.fn(
      async (t: string, owner: string, kind: string, dev: string) => {
        if (t !== 'TECH' || owner !== 'OWNER') return null;
        if (kind === 'inverter' && dev === 'GTI1') return 'control';
        if (kind === 'hybrid' && dev === 'H1') return 'view';
        return null;
      },
    ),
  };
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'firebase' })],
      controllers: [DummyController],
      providers: [
        FakeFirebase,
        { provide: TechnicianService, useValue: technicians },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  const srv = () => request(app.getHttpServer());
  const as = (r: request.Test, who = 'TECH:tech@x.com') =>
    r.set('Authorization', `Bearer ${who}`).set('X-Technician-Owner', 'OWNER');

  it('reads an assigned device as the owner', async () => {
    const r = await as(srv().get('/api/user/devices/GTI1/data/latest'));
    expect(r.body).toEqual({ uid: 'OWNER', technicianUid: 'TECH' });
  });
  it('control: changes settings, the audit names the technician', async () => {
    const r = await as(srv().patch('/api/user/devices/GTI1/settings'));
    expect(r.body).toEqual({
      wrote: 'OWNER',
      actor: 'TECH',
      label: 'Kỹ thuật viên: tech@x.com',
    });
  });
  it('never deletes the device; view only: no command', async () => {
    expect((await as(srv().delete('/api/user/devices/GTI1'))).status).toBe(403);
    expect((await as(srv().post('/api/user/hybrids/H1/command'))).status).toBe(
      403,
    );
  });
  it('not assigned / another account: refused', async () => {
    expect(
      (await as(srv().get('/api/user/devices/GTI2/data/latest'))).status,
    ).toBe(403);
    expect(
      (
        await as(
          srv().get('/api/user/devices/GTI1/data/latest'),
          'EVIL:e@x.com',
        )
      ).status,
    ).toBe(403);
  });
});
