import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import jwksRsa from 'jwks-rsa';

import { OAuthUserPayload } from '../auth.types';
import { OAuthProviderService } from './oauth-provider.base';

/** The one tenant Microsoft keeps every personal account in. */
const PERSONAL_ACCOUNTS = '9188040d-6c67-4c5b-b112-36a304b66dad';

const issuerOf = (tenantId: string): string => `https://login.microsoftonline.com/${tenantId}/v2.0`;

@Injectable()
export class MicrosoftAuthService extends OAuthProviderService<string> {
  private readonly clientId!: string;
  /**
   * Who may vouch for an address: our own organisation, and Microsoft for personal accounts, whose
   * addresses it verifies. Never any organisation: the administrator of one writes the address they
   * like on its accounts, and an address is what an account here is found by.
   */
  private readonly issuers!: [string, string];
  private readonly jwksClient!: jwksRsa.JwksClient;

  constructor() {
    super('Microsoft');

    const config = this.loadConfig(['MICROSOFT_CLIENT_ID', 'MICROSOFT_TENANT_ID']);

    if (config) {
      this.clientId = config['MICROSOFT_CLIENT_ID']!;
      this.issuers = [issuerOf(config['MICROSOFT_TENANT_ID']!), issuerOf(PERSONAL_ACCOUNTS)];
      this.jwksClient = jwksRsa({
        jwksUri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
        cache: true,
        cacheMaxAge: 10 * 60 * 1000,
        rateLimit: true,
      });
    }
  }

  /** `idToken` is the ID token the browser obtained from Microsoft. */
  override async authenticate(idToken: string): Promise<OAuthUserPayload> {
    this.ensureAvailable();

    const decoded = jwt.decode(idToken, { complete: true });

    if (!decoded || typeof decoded.payload === 'string') {
      throw new UnauthorizedException('Invalid Microsoft token format');
    }

    let publicKey: string;
    try {
      const key = await this.jwksClient.getSigningKey(decoded.header.kid);
      publicKey = key.getPublicKey();
    } catch {
      throw new UnauthorizedException('Failed to fetch Microsoft signing key');
    }

    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(idToken, publicKey, {
        algorithms: ['RS256'],
        audience: this.clientId,
        issuer: this.issuers,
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

    const name: string = payload['name'] ?? email.split('@')[0] ?? email;

    return { email, name };
  }
}
