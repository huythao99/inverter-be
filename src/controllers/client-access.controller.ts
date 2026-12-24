import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../auth/guards/admin.guard';
import { ClientAccessService } from '../services/client-access.service';

type AdminRequest = { user?: { username?: string } };

/** CMS "Thiết bị lạ": clients on app accounts that are not our app / web. */
@Controller('api/cms/client-access')
@UseGuards(AdminGuard)
export class ClientAccessController {
  constructor(private readonly access: ClientAccessService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.access.adminList();
  }

  /** { mode: "watch" | "block" } */
  @Patch()
  setMode(@Request() req: AdminRequest, @Body() body: { mode?: unknown }) {
    return this.access.adminSetMode(body?.mode, req.user?.username ?? null);
  }

  /** { decision: "default" | "block" | "allow" } */
  @Patch(':id')
  decide(
    @Request() req: AdminRequest,
    @Param('id') id: string,
    @Body() body: { decision?: unknown },
  ) {
    return this.access.adminDecide(
      id,
      body?.decision,
      req.user?.username ?? null,
    );
  }
}
