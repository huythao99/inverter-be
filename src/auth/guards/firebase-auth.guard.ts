import {
  Injectable,
  ExecutionContext,
  ForbiddenException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import type { FirebaseUser } from '../strategies/firebase.strategy';
import {
  DeviceViewerService,
  parseViewPath,
} from '../../services/device-viewer.service';
import {
  TechnicianService,
  parseTechnicianPath,
} from '../../services/technician.service';
import { ClientAccessService } from '../../services/client-access.service';
import type { TechnicianLevel } from '../../models/technician.schema';

/** request.user while reading a device shared read-only. */
export interface ViewingUser extends FirebaseUser {
  /** Set when request.user.uid is the OWNER's uid (read-only share). */
  viewOnly?: 'invite' | 'link';
  /** The signed-in viewer (invite mode). */
  viewerUid?: string;
  /** Set when request.user.uid is the OWNER's uid (technician role). */
  technicianUid?: string;
  technicianEmail?: string | null;
  technicianLevel?: TechnicianLevel;
}

function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s && s.trim() ? s.trim() : undefined;
}

function pathOf(req: Request): string {
  return (req.originalUrl || req.url || '').split('?')[0];
}

@Injectable()
export class FirebaseAuthGuard extends AuthGuard('firebase') {
  constructor(
    @Optional() private readonly viewers?: DeviceViewerService,
    @Optional() private readonly technicians?: TechnicianService,
    @Optional() private readonly clientAccess?: ClientAccessService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context
      .switchToHttp()
      .getRequest<Request & { user?: ViewingUser }>();

    // Public view link: no account. Handlers see the owner's uid, but only
    // GET requests on that one device get through.
    const token = header(req, 'x-view-token');
    if (token && !req.headers.authorization) {
      const target = parseViewPath(req.method, pathOf(req), 'link');
      if (!target || !this.viewers) {
        throw new ForbiddenException('Link xem chỉ được phép xem thiết bị');
      }
      const link = await this.viewers.resolveLink(token);
      if (
        !link ||
        link.kind !== target.kind ||
        link.deviceId !== target.deviceId
      ) {
        throw new UnauthorizedException(
          'Link không tồn tại hoặc đã bị thu hồi',
        );
      }
      req.user = {
        uid: link.ownerUid,
        viewOnly: 'link',
      } as ViewingUser;
      return true;
    }

    const ok = (await super.canActivate(context)) as boolean;
    if (!ok) return false;

    const user = req.user as FirebaseUser;

    // Signed in with a customer's account but not our app / web: listed in
    // the CMS ("Thiết bị lạ"), refused only when blocked there.
    if (
      this.clientAccess &&
      !this.clientAccess.allows(
        'api',
        header(req, 'user-agent'),
        user.uid,
        pathOf(req),
      )
    ) {
      throw new ForbiddenException('Thiết bị này không được phép kết nối');
    }

    // Technician ("kỹ thuật viên") opening a customer's device it services:
    // swap in the owner's uid for this request after checking the
    // assignment. GET needs the assignment, a change needs "control" and
    // only on the routes parseTechnicianPath allows.
    const techOwner = header(req, 'x-technician-owner');
    if (techOwner && techOwner !== user.uid) {
      const target = parseTechnicianPath(req.method, pathOf(req));
      if (!target || !this.technicians) {
        throw new ForbiddenException(
          'Kỹ thuật viên không được làm thao tác này',
        );
      }
      const level = await this.technicians.access(
        user.uid,
        techOwner,
        target.kind,
        target.deviceId,
      );
      if (!level) {
        throw new ForbiddenException('Bạn không còn phụ trách thiết bị này');
      }
      if (target.write && level !== 'control') {
        throw new ForbiddenException('Bạn chỉ có quyền xem thiết bị này');
      }
      req.user = {
        ...user,
        uid: techOwner,
        technicianUid: user.uid,
        technicianEmail: user.email ?? null,
        technicianLevel: level,
      };
      return true;
    }

    // Invited viewer reading someone else's device: swap in the owner's uid
    // for this (GET-only) request after checking the share.
    const owner = header(req, 'x-view-owner');
    if (owner && owner !== user.uid) {
      const target = parseViewPath(req.method, pathOf(req), 'invite');
      if (!target || !this.viewers) {
        throw new ForbiddenException('Bạn chỉ có quyền xem thiết bị này');
      }
      const granted = await this.viewers.hasGrant(
        user,
        owner,
        target.kind,
        target.deviceId,
      );
      if (!granted) {
        throw new ForbiddenException('Thiết bị không được chia sẻ với bạn');
      }
      req.user = {
        ...user,
        uid: owner,
        viewerUid: user.uid,
        viewOnly: 'invite',
      };
    }
    return true;
  }

  handleRequest<TUser = FirebaseUser>(err: unknown, user: TUser): TUser {
    if (err || !user) {
      if (err instanceof Error) throw err;
      throw new UnauthorizedException('Invalid or expired Firebase token');
    }
    return user;
  }
}
