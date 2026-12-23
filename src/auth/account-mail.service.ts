import { Injectable } from '@nestjs/common';
import { EmailTokenPurpose, LinkedAccount, SignInProvider } from '@prisma/client';

import { frontendLink } from '../config/frontend';
import { MailService } from '../mail/mail.service';
import { DEFAULT_MAIL_LOCALE } from '../mail/mail.types';
import { MailRenderer } from '../mail/mail-renderer.service';
import { LinkedAccountParams } from '../mail/templates/linked-account.template';
import { PrismaService } from '../prisma/prisma.service';
import { EMAIL_TOKEN_LIFETIME_MS, EmailTokenService } from './email-token.service';

/** Web app routes the mailed links open; the page reads `token` and posts it back. */
export const VERIFY_EMAIL_PATH = '/verify-email';
export const RESET_PASSWORD_PATH = '/reset-password';
const SETTINGS_PATH = '/settings';

/** The providers under the names they go by. */
const PROVIDER_NAMES: Record<SignInProvider, string> = {
  google: 'Google',
  github: 'GitHub',
  microsoft: 'Microsoft',
};

interface Recipient {
  id: string;
  email: string;
  username: string;
  nickname: string | null;
}

/**
 * What an account is told about its own security, whatever it chose for its notifications. A
 * single-use link is not issued, and nothing is sent, while the previous one of the same purpose is
 * less than a cooldown old.
 */
@Injectable()
export class AccountMailService {
  constructor(
    private readonly tokens: EmailTokenService,
    private readonly mail: MailService,
    private readonly renderer: MailRenderer,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Answers whether a link went out. The mail names the outside account the address was signed up
   * with, if any: confirming lets it in, and it may not be the reader's.
   */
  async sendVerification(user: Recipient): Promise<boolean> {
    const token = await this.tokens.issue(user.id, EmailTokenPurpose.VERIFY_EMAIL);
    if (token === null) {
      return false;
    }
    const link = await this.prisma.linkedAccount.findFirst({
      where: { userId: user.id },
      select: { provider: true, label: true },
    });
    const rendered = this.renderer.verifyEmail(DEFAULT_MAIL_LOCALE, {
      name: user.nickname ?? user.username,
      url: frontendLink(VERIFY_EMAIL_PATH, { token }),
      expiresInHours: EMAIL_TOKEN_LIFETIME_MS.VERIFY_EMAIL / (60 * 60 * 1000),
      ...(link ? { outside: { provider: PROVIDER_NAMES[link.provider], label: link.label } } : {}),
    });
    this.mail.sendInBackground({ to: user.email, ...rendered });
    return true;
  }

  /**
   * Says to set a password when there is none. Only the owner of the address reads which: the route
   * answers the same after the same work.
   */
  async sendPasswordReset(user: Recipient & { password: string | null }): Promise<void> {
    const token = await this.tokens.issue(user.id, EmailTokenPurpose.RESET_PASSWORD);
    if (token === null) {
      return;
    }
    const rendered = this.renderer.resetPassword(DEFAULT_MAIL_LOCALE, {
      name: user.nickname ?? user.username,
      url: frontendLink(RESET_PASSWORD_PATH, { token }),
      expiresInMinutes: EMAIL_TOKEN_LIFETIME_MS.RESET_PASSWORD / (60 * 1000),
      hasPassword: user.password !== null,
    });
    this.mail.sendInBackground({ to: user.email, ...rendered });
  }

  private sendLinkChange(
    user: Recipient,
    link: LinkedAccount,
    change: LinkedAccountParams['change'],
    at: Date,
  ): void {
    const rendered = this.renderer.linkedAccount(DEFAULT_MAIL_LOCALE, {
      change,
      name: user.nickname ?? user.username,
      provider: PROVIDER_NAMES[link.provider],
      label: link.label,
      at,
      settingsUrl: frontendLink(SETTINGS_PATH),
    });
    this.mail.sendInBackground({ to: user.email, ...rendered });
  }

  /** For a link somebody made by an act of their own, never for one a sign-in made by itself. */
  sendLinked(user: Recipient, link: LinkedAccount): void {
    this.sendLinkChange(user, link, 'linked', link.createdAt);
  }

  sendUnlinked(user: Recipient, link: LinkedAccount): void {
    this.sendLinkChange(user, link, 'unlinked', new Date());
  }
}
