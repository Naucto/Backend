import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import jwksRsa from 'jwks-rsa';

import { OAuthUserPayload } from '../auth.types';
import { OAuthProviderService } from './oauth-provider.base';

/** The one tenant Microsoft keeps every personal account in. */
const PERSONAL_ACCOUNTS = '9188040d-6c67-4c5b-b112-36a304b66dad';

/**
 * The mailboxes Microsoft hosts itself, which nobody but their owner has on a personal account.
 * Any other address on one may be waiting to be verified, or have changed hands since, and the
 * token does not say so: taking it would open the account here of whoever it belongs to.
 */
const MICROSOFT_MAILBOX = /@(outlook|hotmail|live)\.(com|fr)$|@msn\.com$/i;

const issuerOf = (tenantId: string): string => `https://login.microsoftonline.com/${tenantId}/v2.0`;

@Injectable()
export class MicrosoftAuthService extends OAuthProviderService<string> {
  private readonly clientId!: string;
  /**
   * The signing keys of each issuer taken: our own organisation, and personal accounts. Never any
   * other organisation: its administrator writes the address they like on its accounts, and an
   * address is what an account here is found by.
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
  override async authenticate(idToken: string): Promise<OAuthUserPayload> {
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
      }) as jwt.JwtPayload;
    } catch {
      throw new UnauthorizedException('Microsoft token signature invalid');
    }

    // A personal account may sign in with a phone number, which then stands as its username.
    const email = [payload['preferred_username'], payload['email'], payload['upn']].find(
      (claim): claim is string => typeof claim === 'string' && claim.includes('@'),
    );

    if (!email) {
      throw new UnauthorizedException('No email found in Microsoft token');
    }

    if (issuer === issuerOf(PERSONAL_ACCOUNTS) && !MICROSOFT_MAILBOX.test(email)) {
      throw new UnauthorizedException('Microsoft does not vouch for this address');
    }

    const name: string = payload['name'] ?? email.split('@')[0] ?? email;

    return { email, name };
  }
}
