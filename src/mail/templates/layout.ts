import escapeHtml from 'escape-html';

import { frontendLink, frontendUrl } from '../../config/frontend';
import { RenderedMail } from '../mail.types';
import { MailTranslator } from '../mail-i18n';

// TODO(NCTO-317): Use UI kit from frontend to use it on the backend for emails

/** What changes from one mail to the next; the frame around it is the same for every mail. */
export interface MailLayout {
  subject: string;
  /** The line inboxes show after the subject; never displayed in the mail itself. */
  preheader: string;
  /** Small caps beside the logo, naming the kind of mail. */
  tag: string;
  /** Small caps above the heading. */
  eyebrow: string;
  heading: string;
  /** Plain text: escaped here, so a name or a message a user wrote cannot inject markup. */
  paragraphs: string[];
  /**
   * The button. `backup` writes its URL out under it, for a link worth copying by hand when the
   * button does not work: a single-use one, not a way to the home page.
   */
  action?: { label: string; url: string; backup: boolean };
  /** Smaller print under the divider. */
  notes: string[];
}

// The kit's dark palette (packages/ui/src/tokens.css), in hex: mail clients know no CSS variables.
const COLOUR = {
  page: '#0B0A09',
  card: '#131110',
  cardBorder: '#2A2621',
  field: '#0A0806',
  fieldBorder: '#35302A',
  ink: '#EDE6DA',
  body: '#C8BFB3',
  note: '#9C9287',
  muted: '#8A8177',
  faint: '#756C61',
  divider: '#241F1B',
  accent: '#FFD100',
  accentEdge: '#FFE873',
  accentSkirt: '#8A7000',
} as const;

// The kit's three faces. Clients that load web fonts get them; every other one falls back by name.
// Ticketing is the face of the interface, Datasaur only of display titles.
const UI_FONT = "font-family:'Ticketing',Verdana,Geneva,sans-serif;";
const DISPLAY_FONT = "font-family:'Datasaur',Verdana,Geneva,sans-serif;";
const MONO_FONT = "font-family:'HD44780 Mono','Courier New',Courier,monospace;";
/** The kit's label: the interface face, small, in capitals, spaced as its buttons are. */
const SMALL_CAPS = `${UI_FONT}font-size:12px;line-height:14px;letter-spacing:0.06em;text-transform:uppercase;color:${COLOUR.muted};`;

/** Keeps an inbox from padding a short preheader out with the start of the body. */
const PREHEADER_FILLER = ' ͏ '.repeat(40);

/** Width of the logo as drawn; the file is twice that, for high-density screens. */
const LOGO_WIDTH = 132;
/** The kit's pixel (`--nc-px`): every stroke of its drawings is one or more of them. */
const KIT_PX = 3;
/** The face of a large kit button: its 40px less the frame above and the frame and skirt below. */
const BUTTON_FACE_HEIGHT = 31;

const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

function row(content: string, padding: string): string {
  return `<tr><td class="px" style="padding:${padding};">${content}</td></tr>`;
}

/**
 * One row of kit pixels in the button's drawing: a strip across the button, or with `corner` a
 * single 3px cell, coloured or left empty where the drawing cuts a corner out.
 */
function pixelCell(colour: string | null, corner = true): string {
  const width = corner ? ` width="${String(KIT_PX)}"` : '';
  const fill = colour ? ` bgcolor="${colour}"` : '';
  const background = colour ? `background-color:${colour};` : '';
  return `<td${width} height="${String(KIT_PX)}"${fill} style="${background}height:${String(KIT_PX)}px;font-size:0;line-height:0;"></td>`;
}

/**
 * The kit's primary button, drawn as the app draws it: a frame one kit pixel wide in the edge
 * colour with its corners cut out, and under it a skirt one pixel tall, narrower by a pixel on each
 * side and meeting the frame in two corners of its own colour. Mail clients draw no CSS gradients,
 * so each strip is a table cell.
 */
function button(
  action: { label: string; url: string; backup: boolean },
  backupLabel: string,
): string {
  const url = escapeHtml(action.url);
  const label = escapeHtml(action.label);
  const side = `<td width="${String(KIT_PX)}" bgcolor="${COLOUR.accentEdge}" style="width:${String(KIT_PX)}px;background-color:${COLOUR.accentEdge};font-size:0;line-height:0;"></td>`;
  return (
    row(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">` +
        `<tr>${pixelCell(null)}${pixelCell(COLOUR.accentEdge, false)}${pixelCell(null)}</tr>` +
        `<tr>${side}<td bgcolor="${COLOUR.accent}" align="center" height="${String(BUTTON_FACE_HEIGHT)}" style="background-color:${COLOUR.accent};height:${String(BUTTON_FACE_HEIGHT)}px;">` +
        `<a href="${url}" style="display:block;padding:0 18px;${UI_FONT}font-size:15px;line-height:${String(BUTTON_FACE_HEIGHT)}px;letter-spacing:0.06em;text-transform:uppercase;color:${COLOUR.page};text-decoration:none;mso-line-height-rule:exactly;">${label}</a>` +
        `</td>${side}</tr>` +
        `<tr>${pixelCell(COLOUR.accentSkirt)}${pixelCell(COLOUR.accentEdge, false)}${pixelCell(COLOUR.accentSkirt)}</tr>` +
        `<tr>${pixelCell(null)}${pixelCell(COLOUR.accentSkirt, false)}${pixelCell(null)}</tr>` +
        `</table>`,
      '0 36px 0 36px',
    ) + (action.backup ? backupLink(url, backupLabel) : '')
  );
}

function backupLink(url: string, backupLabel: string): string {
  return row(
    `<p style="margin:0 0 7px 0;${SMALL_CAPS}">${escapeHtml(backupLabel)}</p>` +
      `<table ${TABLE}><tr><td bgcolor="${COLOUR.field}" style="background-color:${COLOUR.field};border:1px solid ${COLOUR.fieldBorder};padding:10px 12px;${MONO_FONT}font-size:11px;line-height:17px;word-break:break-all;">` +
      `<a href="${url}" style="color:${COLOUR.body};text-decoration:none;">${url}</a>` +
      `</td></tr></table>`,
    '22px 36px 0 36px',
  );
}

/** Wraps one mail's content in the Naucto frame: logo, card, and the footer every mail shares. */
export function renderLayout({ locale, t }: MailTranslator, layout: MailLayout): RenderedMail {
  const backupLabel = t('layout.backupLink');
  const privacyLabel = t('layout.privacy');
  const automated = t('layout.automated');
  const home = frontendUrl();
  const homeLabel = new URL(home).host;
  const year = String(new Date().getFullYear());

  const paragraphs = layout.paragraphs
    .map(
      (text, i) =>
        `<p style="margin:0 0 ${i === layout.paragraphs.length - 1 ? '24' : '12'}px 0;${UI_FONT}font-size:15px;line-height:22px;color:${COLOUR.body};mso-line-height-rule:exactly;">${escapeHtml(text)}</p>`,
    )
    .join('');
  const notes = layout.notes
    .map(
      (text) =>
        `<p style="margin:0 0 8px 0;${UI_FONT}font-size:13px;line-height:18px;color:${COLOUR.note};mso-line-height-rule:exactly;">${escapeHtml(text)}</p>`,
    )
    .join('');

  const html =
    `<!DOCTYPE html><html lang="${locale}" xmlns="http://www.w3.org/1999/xhtml"><head>` +
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    // Dark by design: told to clients so they do not invert it.
    `<meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light">` +
    `<title>${escapeHtml(layout.subject)}</title>` +
    `<!--[if mso]><style>table,td{font-family:Verdana,Arial,sans-serif!important}</style><![endif]-->` +
    `<style>` +
    `@font-face{font-family:'Ticketing';src:url("${frontendLink('/fonts/Ticketing.ttf')}") format('truetype');font-weight:normal;font-style:normal}` +
    `@font-face{font-family:'Datasaur';src:url("${frontendLink('/fonts/hd44780-variable.ttf')}") format('truetype');font-weight:normal;font-style:normal}` +
    `@font-face{font-family:'HD44780 Mono';src:url("${frontendLink('/fonts/hd44780-mono.ttf')}") format('truetype');font-weight:normal;font-style:normal}` +
    `@media (max-width:620px){.px{padding-left:22px!important;padding-right:22px!important}.h1{font-size:24px!important;line-height:26px!important}}` +
    `a{color:${COLOUR.accent}}` +
    `</style></head>` +
    `<body style="margin:0;padding:0;background-color:${COLOUR.page};">` +
    `<span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;">${escapeHtml(layout.preheader)}${PREHEADER_FILLER}</span>` +
    `<table ${TABLE} bgcolor="${COLOUR.page}" style="background-color:${COLOUR.page};"><tr><td align="center" style="padding:40px 16px;">` +
    `<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">` +
    // Header: logo and the kind of mail.
    `<tr><td style="padding:0 4px 20px 4px;"><table ${TABLE}><tr>` +
    `<td align="left" valign="middle"><img src="${frontendLink('/img/email-logo.png')}" width="${String(LOGO_WIDTH)}" alt="NAUCTO" style="display:block;width:${String(LOGO_WIDTH)}px;height:auto;border:0;outline:none;color:${COLOUR.ink};${MONO_FONT}font-size:16px;letter-spacing:2px;"></td>` +
    `<td align="right" valign="middle" style="${SMALL_CAPS}">${escapeHtml(layout.tag)}</td>` +
    `</tr></table></td></tr>` +
    // Card.
    `<tr><td bgcolor="${COLOUR.card}" style="background-color:${COLOUR.card};border:1px solid ${COLOUR.cardBorder};">` +
    `<table ${TABLE}>` +
    row(
      `<p style="margin:0 0 12px 0;${SMALL_CAPS}mso-line-height-rule:exactly;">${escapeHtml(layout.eyebrow)}</p>` +
        `<h1 class="h1" style="margin:0 0 14px 0;${DISPLAY_FONT}font-size:30px;line-height:32px;font-weight:normal;color:${COLOUR.ink};mso-line-height-rule:exactly;">${escapeHtml(layout.heading)}</h1>` +
        paragraphs,
      '30px 36px 0 36px',
    ) +
    (layout.action ? button(layout.action, backupLabel) : '') +
    row(
      `<table ${TABLE}><tr><td height="1" bgcolor="${COLOUR.divider}" style="height:1px;line-height:1px;font-size:0;background-color:${COLOUR.divider};">&nbsp;</td></tr></table>`,
      '24px 36px 0 36px',
    ) +
    row(notes, '18px 36px 22px 36px') +
    `</table></td></tr>` +
    // Footer.
    `<tr><td align="center" style="padding:24px 16px 0 16px;">` +
    // Two links a gap apart, with nothing drawn between them: the kit's rule for two things.
    `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 8px auto;"><tr>` +
    `<td style="padding:0 12px;${SMALL_CAPS}"><a href="${escapeHtml(frontendLink('/privacy'))}" style="color:${COLOUR.muted};text-decoration:none;">${escapeHtml(privacyLabel)}</a></td>` +
    `<td style="padding:0 12px;${SMALL_CAPS}"><a href="${escapeHtml(home)}" style="color:${COLOUR.muted};text-decoration:none;">${escapeHtml(homeLabel)}</a></td>` +
    `</tr></table>` +
    `<p style="margin:0;${UI_FONT}font-size:12px;line-height:17px;color:${COLOUR.faint};">${escapeHtml(automated)}<br>© ${year} NAUCTO</p>` +
    `</td></tr>` +
    `</table></td></tr></table></body></html>`;

  const text = [
    layout.heading,
    '',
    ...layout.paragraphs.flatMap((line) => [line, '']),
    ...(layout.action ? [`${layout.action.label}: ${layout.action.url}`, ''] : []),
    ...layout.notes.flatMap((line) => [line, '']),
    '--',
    automated,
    `${privacyLabel}: ${frontendLink('/privacy')}`,
  ].join('\n');

  return { subject: layout.subject, html, text };
}
