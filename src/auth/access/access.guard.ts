import { ExecutionContext, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { isObservable, lastValueFrom } from 'rxjs';

import { CodedException } from '../../common/coded.exception';
import { UserService } from '../../routes/user/user.service';
import { AssistantTokens } from '../assistant/assistant-tokens';
import { TokenInfo } from '../auth.types';
import {
  Access,
  ACCESS_KEY,
  ALLOWED_WHILE_SUSPENDED_KEY,
  REQUIRES_RECENT_AUTH_KEY,
  STAFF_SESSION_REQUIRED,
} from './access.decorators';
import { RecentAuthentication } from './recent-authentication';
import { ADMIN, holdsRole, VIEWER } from './roles';
import { accountSuspended, currentSuspension, SuspensionState } from './suspension';

/** What a route that states nothing gets: forgetting to annotate one must not open it. */
const DEFAULT_ACCESS: Access = { kind: 'role', role: ADMIN };

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface AccessRequest {
  method: string;
  headers: { authorization?: string };
  user?: ({ id: string } & Partial<SuspensionState>) | null;
  /** Set by passport from the strategy once the token verified. */
  authInfo?: TokenInfo;
}

/**
 * The application's only authentication guard, registered globally: every route is decided by the
 * access its handler or, failing that, its controller declares.
 */
@Injectable()
export class AccessGuard extends AuthGuard('jwt') {
  constructor(
    private readonly reflector: Reflector,
    private readonly userService: UserService,
    private readonly moduleRef: ModuleRef,
    private readonly recentAuthentication: RecentAuthentication,
  ) {
    super();
  }

  /** Runs the JWT strategy, which attaches the account to the request or throws a 401. */
  private async authenticate(context: ExecutionContext): Promise<void> {
    const activated = super.canActivate(context);
    await (isObservable(activated) ? lastValueFrom(activated) : activated);
  }

  /** An assistant's access token, which only the routes an assistant calls take. */
  private async authenticateAssistant(request: AccessRequest): Promise<void> {
    const tokens = this.moduleRef.get(AssistantTokens, { strict: false });
    const { account, grant } = await tokens.verify(request.headers.authorization);
    request.user = account;
    request.authInfo = { staff: false, assistantGrant: grant };
  }

  /**
   * A suspended account still signs in and reads, so it can see why and look after its account. It
   * writes only where a route says so, and holds no staff power at all.
   */
  private refuseSuspended(access: Access, request: AccessRequest, context: ExecutionContext): void {
    const suspension = request.user ? currentSuspension(request.user) : null;
    if (!suspension) {
      return;
    }
    // Its assistant reads for it, and writes nothing: no write it keeps is the assistant's to make.
    const allowed =
      (access.kind === 'assistant' && READ_METHODS.has(request.method)) ||
      (access.kind === 'auth' &&
        (READ_METHODS.has(request.method) ||
          this.reflector.get<boolean | undefined>(
            ALLOWED_WHILE_SUSPENDED_KEY,
            context.getHandler(),
          ) === true));
    if (!allowed) {
      throw accountSuspended(suspension);
    }
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const access =
      this.reflector.getAllAndOverride<Access | undefined>(ACCESS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? DEFAULT_ACCESS;
    const request = context.switchToHttp().getRequest<AccessRequest>();

    if (access.kind === 'public') {
      try {
        await this.authenticate(context);
      } catch {
        request.user = null;
      }
      if (request.authInfo?.staff === true) {
        request.user = null;
      }
      return true;
    }

    if (access.kind === 'assistant') {
      await this.authenticateAssistant(request);
      this.refuseSuspended(access, request, context);
      return true;
    }

    await this.authenticate(context);
    const staffToken = request.authInfo?.staff === true;

    // A 401 rather than a 403: the admin console renews its token on a 401, which is what turns a
    // token issued before the staff scope existed into one that carries it.
    if (access.kind === 'staff' && !staffToken) {
      throw new CodedException(
        HttpStatus.UNAUTHORIZED,
        STAFF_SESSION_REQUIRED,
        'Staff session required',
      );
    }
    // The two kinds of token never stand in for each other: one taken from the admin console
    // cannot act as its account on the site.
    if (access.kind !== 'staff' && staffToken) {
      throw new UnauthorizedException('A staff session opens the admin console only');
    }

    this.refuseSuspended(access, request, context);

    const userId = request.user?.id;
    if (userId === undefined) {
      return false;
    }
    if (this.reflector.get<boolean | undefined>(REQUIRES_RECENT_AUTH_KEY, context.getHandler())) {
      await this.recentAuthentication.require(userId, request.authInfo?.sessionId);
    }

    if (access.kind === 'auth') {
      return true;
    }

    const role = await this.userService.getUserRole(userId);
    if (holdsRole(role, access.role)) {
      return true;
    }
    // A viewer observes the admin console: every read of it, whatever role the route asks of those
    // who act there, and no write. Outside the console it is an ordinary account.
    return access.kind === 'staff' && role === VIEWER && READ_METHODS.has(request.method);
  }
}
