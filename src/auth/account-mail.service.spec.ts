import { uuidOf } from '../../test/uuid';
import { MailService } from '../mail/mail.service';
import { MailRenderer } from '../mail/mail-renderer.service';
import { PrismaService } from '../prisma/prisma.service';
import { AccountMailService } from './account-mail.service';
import { EmailTokenService } from './email-token.service';

describe('AccountMailService', () => {
  const user = {
    id: uuidOf(3),
    email: 'ada@example.com',
    username: 'ada',
    nickname: null,
    password: 'hash',
  };
  const rendered = { subject: 'subject', html: '<p>html</p>', text: 'text' };

  let tokens: { issue: jest.Mock };
  let mail: { sendInBackground: jest.Mock };
  let renderer: { verifyEmail: jest.Mock; resetPassword: jest.Mock };
  let prisma: { linkedAccount: { findFirst: jest.Mock } };
  let service: AccountMailService;

  beforeEach(() => {
    prisma = { linkedAccount: { findFirst: jest.fn().mockResolvedValue(null) } };
    tokens = { issue: jest.fn() };
    mail = { sendInBackground: jest.fn() };
    renderer = {
      verifyEmail: jest.fn().mockReturnValue(rendered),
      resetPassword: jest.fn().mockReturnValue(rendered),
    };
    service = new AccountMailService(
      tokens as unknown as EmailTokenService,
      mail as unknown as MailService,
      renderer as unknown as MailRenderer,
      prisma as unknown as PrismaService,
    );
  });

  it.each([
    ['confirmation', 'sendVerification', 'VERIFY_EMAIL'],
    ['reset', 'sendPasswordReset', 'RESET_PASSWORD'],
  ] as const)('should mail the %s link it was issued', async (_kind, send, purpose) => {
    tokens.issue.mockResolvedValue('the-token');

    await service[send](user);

    expect(tokens.issue).toHaveBeenCalledWith(uuidOf(3), purpose);
    expect(mail.sendInBackground).toHaveBeenCalledWith({ to: 'ada@example.com', ...rendered });
  });

  it.each([
    ['confirmation', 'sendVerification'],
    ['reset', 'sendPasswordReset'],
  ] as const)(
    'should mail nothing when no %s link was issued during the cooldown',
    async (_kind, send) => {
      tokens.issue.mockResolvedValue(null);

      await service[send](user);

      expect(mail.sendInBackground).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['hash', true],
    [null, false],
  ])('should tell whether there is a password to reset (%p)', async (password, hasPassword) => {
    tokens.issue.mockResolvedValue('the-token');

    await service.sendPasswordReset({ ...user, password });

    expect(renderer.resetPassword).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ hasPassword }),
    );
  });

  it('should name the outside account the address was signed up with, which confirming lets in', async () => {
    tokens.issue.mockResolvedValue('the-token');
    prisma.linkedAccount.findFirst.mockResolvedValue({
      provider: 'microsoft',
      label: 'someone@example.com',
    });

    await expect(service.sendVerification(user)).resolves.toBe(true);

    expect(renderer.verifyEmail).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ outside: { provider: 'Microsoft', label: 'someone@example.com' } }),
    );
  });

  it('should say that no confirmation went out during the cooldown', async () => {
    tokens.issue.mockResolvedValue(null);

    await expect(service.sendVerification(user)).resolves.toBe(false);
  });
});
