import { SignInProvider } from '@prisma/client';
import { Request } from 'express';

import { SuspensionState } from './access/suspension';
import type { AssistantGrant } from './assistant/assistant-tokens';
import { UserDto } from './dto/user.dto';

/** The scope of an access token issued by the staff sign-in of the admin console. */
export const STAFF_SCOPE = 'staff';

export interface JwtPayload {
  sub: string;
  email: string;
  scope?: typeof STAFF_SCOPE;
  /** The session it was issued for: the id of its refresh token, which a renewal keeps. */
  sid?: string;
}

/** What a verified access token says beyond whose it is. Reaches a guard as `request.authInfo`. */
export interface TokenInfo {
  staff: boolean;
  /** The session it was issued for, open or not; undefined on a token that does not say. */
  sessionId?: string | undefined;
  /** The grant of the assistant that sent it, on the routes an assistant calls. */
  assistantGrant?: AssistantGrant;
}

export interface RequestWithUser extends Request {
  user: UserDto & SuspensionState;
  authInfo: TokenInfo;
}

/** A request to a route an assistant calls: the account it acts for, and its grant. */
export interface RequestFromAssistant extends RequestWithUser {
  authInfo: TokenInfo & { assistantGrant: AssistantGrant };
}

/** A request to a `@Public()` route: the account when a valid token came with it, else null. */
export type RequestWithOptionalUser = Omit<Request, 'user'> & { user: UserDto | null };

/** Somebody's account at a sign-in provider, as the provider describes it once they signed in. */
export interface OutsideIdentity {
  /** The provider's own identifier: the one thing about the account that never changes hands. */
  subject: string;
  /** What the person knows the account by, its address or its login. */
  label: string;
  email: string | null;
  /**
   * Whether the provider guarantees that the address is theirs. An address it does not vouch for
   * may be somebody else's, so it opens nothing by itself.
   */
  vouched: boolean;
  name: string;
}

export interface OutsideAccount extends OutsideIdentity {
  provider: SignInProvider;
}
