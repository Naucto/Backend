import { RenderedMail } from '../mail.types';
import { MailTranslator } from '../mail-i18n';
import { renderLayout } from './layout';

export interface ResetPasswordParams {
  name: string;
  url: string;
  expiresInMinutes: number;
  /** Without one there is nothing to reset, nor a password that stays as it is. */
  hasPassword: boolean;
}

export function renderResetPassword(
  translator: MailTranslator,
  params: ResetPasswordParams,
): RenderedMail {
  const { t } = translator;
  const kind = params.hasPassword ? 'resetPassword' : 'setPassword';
  return renderLayout(translator, {
    subject: t(`${kind}.subject`),
    preheader: t(`${kind}.preheader`),
    tag: t(`${kind}.tag`),
    heading: t(`${kind}.heading`),
    paragraphs: [t(`${kind}.intro`, { name: params.name })],
    action: { label: t(`${kind}.action`), url: params.url, backup: true },
    notes: [t(`${kind}.expiry`, { minutes: params.expiresInMinutes }), t(`${kind}.ignore`)],
  });
}
