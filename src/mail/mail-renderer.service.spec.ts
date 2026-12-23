import { Test } from '@nestjs/testing';
import escapeHtml from 'escape-html';
import { I18nModule } from 'nestjs-i18n';

import { withEnv } from '../../test/env';
import { MAIL_I18N_OPTIONS, MailKey } from './mail-i18n';
import { MailRenderer } from './mail-renderer.service';
import { MailLayout, renderLayout } from './templates/layout';

/** The renderer over the real translation files, so a key missing from them fails here. */
async function buildRenderer(): Promise<MailRenderer> {
  const module = await Test.createTestingModule({
    imports: [I18nModule.forRoot(MAIL_I18N_OPTIONS)],
    providers: [MailRenderer],
  }).compile();
  await module.init();
  return module.get(MailRenderer);
}

describe('MailRenderer', () => {
  let renderer: MailRenderer;

  beforeAll(async () => {
    renderer = await buildRenderer();
  });

  it('should put the confirmation link in both the HTML and the text', () => {
    const url = 'http://localhost:3001/verify-email?token=abc';
    const mail = renderer.verifyEmail('en', { name: 'Ada', url, expiresInHours: 24 });

    expect(mail.subject).toBe('Confirm your email address');
    expect(mail.html).toContain('Hi Ada, thanks for signing up.');
    expect(mail.html).toContain(`href="${escapeHtml(url)}"`);
    expect(mail.text).toContain(url);
    expect(mail.text).toContain('expires in 24 hours');
  });

  it('should warn of the outside account that confirming the address lets in', () => {
    const mail = renderer.verifyEmail('en', {
      name: 'Ada',
      url: 'http://localhost:3001/verify-email?token=abc',
      expiresInHours: 24,
      outside: { provider: 'Microsoft', label: '<i>eve@example.com</i>' },
    });

    expect(mail.text).toContain(
      'Only confirm if you just signed in with Microsoft: the Microsoft account <i>eve@example.com</i> can then sign in',
    );
    expect(mail.html).not.toContain('<i>');
  });

  it.each([
    [
      'reset the password of an account that has one',
      true,
      'Reset your password',
      [
        'Reset your password',
        'Hi Ada, someone asked to reset the password of your account. Choose a new one with the button below.',
        'Choose a new password: http://localhost:3001/reset-password?token=abc',
        'This link works once and expires in 60 minutes. Every device signed in to your account is signed out when the password changes.',
        'If you didn’t ask for this, you can ignore this email: your password stays as it is.',
      ],
    ],
    [
      'set one on an account that has none',
      false,
      'Set a password',
      [
        'Set a password',
        'Hi Ada, someone asked to set a password for your account, which has none yet. Choose one with the button below.',
        'Choose a password: http://localhost:3001/reset-password?token=abc',
        'This link works once and expires in 60 minutes. Every device signed in to your account is signed out when the password is set.',
        'If you didn’t ask for this, you can ignore this email: nothing changes on your account.',
      ],
    ],
  ])('should say to %s', (_case, hasPassword, subject, lines) => {
    const mail = renderer.resetPassword('en', {
      name: 'Ada',
      url: 'http://localhost:3001/reset-password?token=abc',
      expiresInMinutes: 60,
      hasPassword,
    });

    expect(mail.subject).toBe(subject);
    expect(mail.html).toContain('>Security</p>');
    expect(mail.text.split('\n--\n')[0]?.trim()).toBe(lines.join('\n\n'));
  });

  it('should say which outside account was linked, and when', () => {
    withEnv({ FRONTEND_URL: 'https://naucto.net' });
    const mail = renderer.linkedAccount('en', {
      change: 'linked',
      name: 'Lena',
      provider: 'Microsoft',
      label: 'lena.marchand@outlook.com',
      at: new Date('2026-12-23T14:10:00Z'),
      settingsUrl: 'https://naucto.net/settings',
    });

    expect(mail.subject).toBe('Microsoft was linked to your account');
    expect(mail.text).toContain(
      'Hi Lena, lena.marchand@outlook.com can now sign in to your Naucto account. It was linked on 23 December 2026 at 14:10 UTC.',
    );
    expect(mail.html).toContain('href="https://naucto.net/settings"');
  });

  it('should say which outside account was unlinked', () => {
    const mail = renderer.linkedAccount('en', {
      change: 'unlinked',
      name: 'Lena',
      provider: 'GitHub',
      label: 'lenamarchand',
      at: new Date('2026-12-23T14:10:00Z'),
      settingsUrl: 'https://naucto.net/settings',
    });

    expect(mail.subject).toBe('GitHub was unlinked from your account');
    expect(mail.text).toContain('lenamarchand can no longer sign in to your Naucto account.');
    // Whoever lost their way in, or never had a password, can still do this.
    expect(mail.text).toContain('Forgot your password?');
  });

  it('should escape what users wrote, so a notification cannot carry markup', () => {
    const mail = renderer.notification('en', {
      name: '<b>Ada</b>',
      title: 'Invite',
      message: 'Bob invited you to play <script>alert(1)</script>',
      url: 'http://localhost:3001/',
    });

    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.html).not.toContain('<b>Ada</b>');
    // Plain text needs no escaping.
    expect(mail.text).toContain('<script>alert(1)</script>');
  });

  it('should throw on a key the translation files lack, rather than mail its name', () => {
    const { t } = renderer.translator('en');

    expect(() => t('verifyEmail.nothingHere' as MailKey)).toThrow();
  });

  it('should leave no placeholder unfilled', () => {
    const mails = [
      renderer.verifyEmail('en', { name: 'Ada', url: 'https://x', expiresInHours: 24 }),
      ...[true, false].map((hasPassword) =>
        renderer.resetPassword('en', {
          name: 'Ada',
          url: 'https://x',
          expiresInMinutes: 60,
          hasPassword,
        }),
      ),
      renderer.notification('en', { name: 'Ada', title: 'T', message: 'M', url: 'https://x' }),
      renderer.linkedAccount('en', {
        change: 'linked',
        name: 'Ada',
        provider: 'Google',
        label: 'ada@example.com',
        at: new Date(),
        settingsUrl: 'https://x',
      }),
    ];

    for (const mail of mails) {
      expect(mail.text).not.toMatch(/\{\w+\}/);
    }
  });
});

describe('mail layout', () => {
  let renderer: MailRenderer;
  const base: MailLayout = {
    subject: 'Subject',
    preheader: 'Preview line',
    tag: 'Welcome',
    heading: 'Heading',
    paragraphs: ['Body'],
    notes: ['Note'],
  };

  beforeAll(async () => {
    renderer = await buildRenderer();
  });

  const render = (layout: MailLayout): ReturnType<typeof renderLayout> =>
    renderLayout(renderer.translator('en'), layout);

  it('should draw the logo, the tag and the hidden preview line', () => {
    withEnv({ FRONTEND_URL: 'https://naucto.net' });
    const mail = render(base);

    expect(mail.html).toContain('<html lang="en"');
    expect(mail.html).toContain('src="https://naucto.net/img/email-logo-on-dark.png"');
    expect(mail.html).toContain('>Welcome</p>');
    expect(mail.html).toContain('Preview line');
    expect(mail.html).toContain('href="https://naucto.net/privacy"');
    expect(mail.html).toContain('>naucto.net</a>');
  });

  it('should be dark inline, with the light palette for the clients that ask for it', () => {
    withEnv({ FRONTEND_URL: 'https://naucto.net' });
    const mail = render({
      ...base,
      action: { label: 'Go', url: 'https://naucto.net/x', backup: false },
    });
    const light = /@media \(prefers-color-scheme:light\)\{.*?\}\}/.exec(mail.html)?.[0] ?? '';
    const inline = mail.html.replace(light, '');

    expect(inline).toContain('background-color:#0b0a09;');
    expect(inline).toContain('src="https://naucto.net/img/email-logo-on-light.png"');
    expect(inline).toContain("url('https://naucto.net/img/email-scrim-dark.png')");
    expect(light).toContain('.b-page{background-color:#e6e8ec!important}');
    expect(light).toContain('.b-primary{background-color:#15181d!important}');
    expect(light).toContain("url('https://naucto.net/img/email-scrim-light.png')");
    // With pictures off, the logo shown on each ground leaves its name readable there.
    expect(inline).toMatch(/<img class="only-dark"[^>]*alt="NAUCTO"[^>]*color:#ede6da;/);
    expect(inline).toMatch(/<img class="only-light"[^>]*alt="NAUCTO"[^>]*color:#15181d;/);
    // Every class the light palette restyles is one the mail uses, and the other way round.
    const restyled = [...light.matchAll(/\.([bfu]-\w+)\{/g)].map((match) => match[1]);
    const used = new Set(
      [...inline.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]?.split(' ')),
    );
    expect(new Set(restyled)).toEqual(
      new Set([...used].filter((name) => name && /^[bfu]-/.test(name))),
    );
  });

  it('should write the link out beside the button, for clients that do not follow it', () => {
    const mail = render({
      ...base,
      action: { label: 'Go', url: 'https://naucto.net/x?a=1&b=2', backup: true },
    });

    expect(mail.html).toContain('Backup link');
    expect(mail.html).toContain('https://naucto.net/x?a=1&amp;b=2</a>');
    expect(mail.text).toContain('Go: https://naucto.net/x?a=1&b=2');
  });

  it('should leave the link out when it is only a way to the site', () => {
    const mail = render({
      ...base,
      action: { label: 'Open', url: 'https://naucto.net/', backup: false },
    });

    expect(mail.html).toContain('>Open</a>');
    expect(mail.html).not.toContain('Backup link');
  });
});
