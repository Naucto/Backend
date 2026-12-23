import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import jwksRsa from 'jwks-rsa';

import { OutsideIdentity } from '../auth.types';
import { OAuthProviderService } from './oauth-provider.base';

/** The one tenant Microsoft keeps every personal account in. */
const PERSONAL_ACCOUNTS = '9188040d-6c67-4c5b-b112-36a304b66dad';

/**
 * The mailboxes Microsoft hosts itself, which nobody but their owner has on a personal account, so
 * the only ones it vouches for there. Any other address on one may be waiting to be verified, or
 * have changed hands since, and the token does not say so.
 */
const MICROSOFT_MAILBOX = /@(outlook|hotmail|live)\.(com|fr)$|@msn\.com$/i;

/**
 * A token stays valid for an hour, which is long for something that proves who is there now.
 * Microsoft dates one five minutes before it hands it out, so this leaves about five.
 */
const ID_TOKEN_MAX_AGE = '10m';

const issuerOf = (tenantId: string): string => `https://login.microsoftonline.com/${tenantId}/v2.0`;

@Injectable()
export class MicrosoftAuthService extends OAuthProviderService<string> {
  private readonly clientId!: string;
  /**
   * The signing keys of each issuer taken: our own organisation, and personal accounts. Never any
   * other organisation: its administrator writes the address they like on its accounts, and an
   * address we vouch for opens the account here that has it.
   */
  private readonly keysOf!: ReadonlyMap<string | undefined, jwksRsa.JwksClient>;

  constructor() {
    super('Microsoft');

    const config = this.loadConfig(['MICROSOFT_CLIENT_ID', 'MICROSOFT_TENANT_ID']);

    if (config) {
      this.clientId = config['MICROSOFT_CLIENT_ID']!;
      this.keysOf = new Map(
        [config['MICROSOFT_TENANT_ID']!, PERSONAL_ACCOUNTS].map((tenantId) => [
          issuerOf(tenantId),
          jwksRsa({
            jwksUri: `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`,
            cache: true,
            cacheMaxAge: 10 * 60 * 1000,
            rateLimit: true,
          }),
        ]),
      );
    }
  }

  /** `idToken` is the ID token the browser obtained from Microsoft. */
  override async authenticate(idToken: string): Promise<OutsideIdentity> {
    this.ensureAvailable();

    const decoded = jwt.decode(idToken, { complete: true });

    if (!decoded || typeof decoded.payload === 'string') {
      throw new UnauthorizedException('Invalid Microsoft token format');
    }

    const issuer = decoded.payload.iss;
    const keys = this.keysOf.get(issuer);

    if (!keys) {
      throw new UnauthorizedException('Microsoft organisation not accepted');
    }

    let publicKey: string;
    try {
      const key = await keys.getSigningKey(decoded.header.kid);
      publicKey = key.getPublicKey();
    } catch {
      throw new UnauthorizedException('Failed to fetch Microsoft signing key');
    }

    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(idToken, publicKey, {
        algorithms: ['RS256'],
        audience: this.clientId,
        issuer,
        maxAge: ID_TOKEN_MAX_AGE,
      }) as jwt.JwtPayload;
    } catch {
      throw new UnauthorizedException('Microsoft token signature invalid');
    }

    // Not `sub`, which another application registered with Microsoft would read differently: these
    // two are the same for all, and an object id is only unique within its tenant.
    const { tid, oid, preferred_username: username } = payload as Record<string, unknown>;
    if (typeof tid !== 'string' || typeof oid !== 'string' || !tid || !oid) {
      throw new UnauthorizedException('Microsoft token missing required fields');
    }

    // A personal account may sign in with a phone number, which then stands as its username.
    const email = [username, payload['email'], payload['upn']].find(
      (claim): claim is string => typeof claim === 'string' && claim.includes('@'),
    );

    const label = email ?? (typeof username === 'string' ? username : 'Microsoft');

    return {
      subject: `${tid}:${oid}`,
      label,
      email: email ?? null,
      vouched:
        email !== undefined &&
        (issuer !== issuerOf(PERSONAL_ACCOUNTS) || MICROSOFT_MAILBOX.test(email)),
      name: payload['name'] ?? label.split('@')[0] ?? label,
    };
  }
}
