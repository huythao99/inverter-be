import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { FirebaseAuthGuard } from '../auth/guards/firebase-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { CurrentFirebaseUser } from '../auth/decorators/firebase-user.decorator';
import { FirebaseUser } from '../auth/strategies/firebase.strategy';
import { TechnicianService } from '../services/technician.service';

/**
 * "Kỹ thuật viên" role (seller / installer), app side. The devices are
 * assigned in the CMS; opening one goes through the normal device endpoints
 * with the header `X-Technician-Owner: <ownerUid>` (see FirebaseAuthGuard).
 */
@Controller('api/user/technician')
@UseGuards(FirebaseAuthGuard)
export class TechnicianController {
  constructor(private readonly technicians: TechnicianService) {}

  @Get('me')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  me(@CurrentFirebaseUser() user: FirebaseUser) {
    return this.technicians.me(user.uid);
  }

  /** Technician: the devices it services, one row per (device, owner). */
  @Get('devices')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  devices(@CurrentFirebaseUser() user: FirebaseUser) {
    return this.technicians.devices(user.uid);
  }

  /**
   * Technician adds a customer's device itself: { deviceId, kind:
   * inverter|charger|hybrid, email: the customer's login }. The device must
   * be in that account already; works at once.
   */
  @Post('devices')
  addDevice(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Body() body: { deviceId?: unknown; kind?: unknown; email?: unknown },
  ) {
    return this.technicians.selfAdd(user.uid, user.email ?? null, body ?? {});
  }

  /** Customer: who services my devices (read only). */
  @Get('of-my-devices')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  ofMyDevices(@CurrentFirebaseUser() user: FirebaseUser) {
    return this.technicians.ofOwner(user.uid);
  }
}

/** CMS: give / change / remove the role, assign / remove devices. */
@Controller('api/cms/technicians')
@UseGuards(AdminGuard)
export class CmsTechnicianController {
  constructor(private readonly technicians: TechnicianService) {}

  @Get()
  list() {
    return this.technicians.adminList();
  }

  /** { email, name?, phone?, maxDevices?, level?, note? } */
  @Post()
  create(
    @Request() req: { user?: { username?: string } },
    @Body() body: Record<string, unknown>,
  ) {
    return this.technicians.adminCreate(body ?? {}, req.user?.username ?? null);
  }

  /** { name?, phone?, maxDevices?, level?, active?, note? } */
  @Patch(':id')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.technicians.adminUpdate(id, body ?? {});
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.technicians.adminRemove(id);
  }

  @Get(':id/devices')
  devices(@Param('id') id: string) {
    return this.technicians.adminDevices(id);
  }

  /**
   * { ids: "GTIControl1380-1396, HybridControl0016", note?, owner? }.
   * owner = userId (Firebase uid) or email of the customer: only that
   * account's unit (ids can be shared by two units).
   */
  @Post(':id/devices')
  addDevices(
    @Request() req: { user?: { username?: string } },
    @Param('id') id: string,
    @Body() body: { ids?: unknown; note?: unknown; owner?: unknown },
  ) {
    return this.technicians.adminAddDevices(
      id,
      body ?? {},
      req.user?.username ?? null,
    );
  }

  @Delete('devices/:assignmentId')
  removeDevice(@Param('assignmentId') assignmentId: string) {
    return this.technicians.adminRemoveDevice(assignmentId);
  }
}
