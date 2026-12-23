import { MailLocale, RenderedMail } from '../mail.types';
import { MailTranslator } from '../mail-i18n';
import { renderLayout } from './layout';

/** How each language of a mail writes a date. */
const DATE_LOCALES: Record<MailLocale, string> = { en: 'en-GB' };

export interface LinkedAccountParams {
  change: 'linked' | 'unlinked';
  name: string;
  provider: string;
  /** The address or the login of the outside account. */
  label: string;
  at: Date;
  settingsUrl: string;
}

export function renderLinkedAccount(
  translator: MailTranslator,
  { change, name, provider, label, at, settingsUrl }: LinkedAccountParams,
): RenderedMail {
  const { locale, t } = translator;
  const date = new Intl.DateTimeFormat(DATE_LOCALES[locale], {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(at);
  const intro = t(`linkedAccount.${change}Intro`, { name, label, date });

  return renderLayout(translator, {
    subject: t(`linkedAccount.${change}`, { provider }),
    preheader: intro,
    tag: t('linkedAccount.tag'),
    heading: t(`linkedAccount.${change}`, { provider }),
    paragraphs: [intro, t(`linkedAccount.${change}NotYou`)],
    action: { label: t('linkedAccount.action'), url: settingsUrl, backup: false },
    notes: [],
  });
}
