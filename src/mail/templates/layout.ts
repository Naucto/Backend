import escapeHtml from 'escape-html';

import { frontendLink, frontendUrl } from '../../config/frontend';
import { RenderedMail } from '../mail.types';
import { MailTranslator } from '../mail-i18n';

// TODO(NCTO-317): Use UI kit from frontend to use it on the backend for emails

/**
 * The button. `backup` writes its URL out above it, for a link worth copying by hand when the
 * button does not work: a single-use one, not a way to the home page.
 */
export interface MailAction {
  label: string;
  url: string;
  backup: boolean;
}

/** What changes from one mail to the next; the frame around it is the same for every mail. */
export interface MailLayout {
  subject: string;
  /** The line inboxes show after the subject; never displayed in the mail itself. */
  preheader: string;
  /** Small caps in the card's head row, naming the kind of mail. */
  tag: string;
  heading: string;
  /** Plain text: escaped here, so a name or a message a user wrote cannot inject markup. */
  paragraphs: string[];
  action?: MailAction;
  /** Smaller print under the body. */
  notes: string[];
}

// The kit's two palettes (packages/ui/src/tokens.css), in hex: mail clients know no CSS variables.
// Only the roles a mail draws with.
const PALETTE = {
  dark: {
    page: '#0b0a09',
    panel: '#131110',
    inset: '#0a0806',
    well: '#020101',
    skirt: '#211d19',
    line: '#2a2621',
    lineStrong: '#35302a',
    ink: '#ede6da',
    inkBody: '#c8bfb3',
    ink3: '#8a8177',
    ink4: '#756c61',
    goldInk: '#ffd100',
    primary: '#ffd100',
    primaryEdge: '#ffe873',
    primarySkirt: '#8a7000',
    onPrimary: '#0b0a09',
  },
  light: {
    page: '#e6e8ec',
    panel: '#f2f3f6',
    inset: '#dcdfe5',
    well: '#8e95a2',
    skirt: '#8e95a2',
    line: '#c3c8d1',
    lineStrong: '#a7aeba',
    ink: '#15181d',
    inkBody: '#333941',
    ink3: '#646c78',
    ink4: '#7b8390',
    goldInk: '#234975',
    primary: '#15181d',
    primaryEdge: '#474d57',
    primarySkirt: '#000000',
    onPrimary: '#dde8f7',
  },
} as const;

type Role = keyof (typeof PALETTE)['dark'];

// The kit's three faces. Clients that load web fonts get them; every other one falls back by name.
// Ticketing is the face of the interface, Datasaur only of display titles.
const UI_FONT = "font-family:'Ticketing',Verdana,Geneva,sans-serif;";
const DISPLAY_FONT = "font-family:'Datasaur',Verdana,Geneva,sans-serif;";
const MONO_FONT = "font-family:'HD44780 Mono','Courier New',Courier,monospace;";

/** Keeps an inbox from padding a short preheader out with the start of the body. */
const PREHEADER_FILLER = ' ͏ '.repeat(40);

/** Width of the logo as drawn; the file is four times that, for high-density screens. */
const LOGO_WIDTH = 132;
const LOGO_HEIGHT = 24;
const CARD_WIDTH = 560;
/** The kit's pixel (`--nc-px`): every stroke of its drawings is one or more of them. */
const KIT_PX = 3;
/** The face of a large kit button: its 40px less the frame above and the frame and skirt below. */
const BUTTON_FACE_HEIGHT = 31;
/** The dialog's head row: the kit's tallest control (`--nc-h-xl`, 44px) less the rule under it. */
const HEAD_ROW_HEIGHT = 44 - KIT_PX;

const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';
const NO_TEXT = 'font-size:0;line-height:0;';

interface Paint {
  bg?: Role;
  fg?: Role;
  borderBottom?: Role;
}

/**
 * Where a mail's colours are written. Dark comes first: every coloured property is inline in the
 * dark palette, under a class naming its role, and the light palette restyles the classes the mail
 * used, for the clients that read `prefers-color-scheme`. The others keep the dark mail whole.
 */
class Painter {
  private readonly used = new Map<string, string>();

  /** The attributes of a tag painted with `paint`, `style` after its colours. */
  attrs(paint: Paint, style = '', className = ''): string {
    const classes = className ? [className] : [];
    let attrs = '';
    let colours = '';
    if (paint.bg) {
      const colour = PALETTE.dark[paint.bg];
      attrs += ` bgcolor="${colour}"`;
      colours += `background-color:${colour};`;
      classes.push(this.use('b', paint.bg, `background-color:${PALETTE.light[paint.bg]}`));
    }
    if (paint.fg) {
      colours += `color:${PALETTE.dark[paint.fg]};`;
      classes.push(this.use('f', paint.fg, `color:${PALETTE.light[paint.fg]}`));
    }
    if (paint.borderBottom) {
      colours += `border-bottom:${String(KIT_PX)}px solid ${PALETTE.dark[paint.borderBottom]};`;
      classes.push(
        this.use(
          'u',
          paint.borderBottom,
          `border-bottom-color:${PALETTE.light[paint.borderBottom]}`,
        ),
      );
    }
    const classAttr = classes.length ? ` class="${classes.join(' ')}"` : '';
    return `${attrs}${classAttr} style="${colours}${style}"`;
  }

  /** The light scheme, once the whole mail is drawn. */
  lightScheme(scrim: string): string {
    const rules = [...this.used].map(([name, rule]) => `.${name}{${rule}!important}`).join('');
    return (
      `@media (prefers-color-scheme:light){${rules}` +
      `.only-dark{display:none!important}` +
      `.only-light{display:block!important;max-height:none!important;overflow:visible!important}` +
      `.scrim{background-image:url('${scrim}')!important}}`
    );
  }

  private use(kind: string, role: Role, rule: string): string {
    const name = `${kind}-${role}`;
    this.used.set(name, rule);
    return name;
  }
}

interface Bevel {
  /** Small bevels step their corners once, large ones twice. */
  steps: 1 | 2;
  /** A raised bevel: its skirt one kit pixel under the frame. */
  skirt?: Role;
  edge: Role;
  /** The bottom run, when it is not the edge's colour: a well lit from above. */
  bottom?: Role;
  fill: Role;
  content: string;
  /** Style of the cell holding the content. */
  cell?: string;
  fullWidth?: boolean;
}

/**
 * A kit bevel (the `bevel` utility of tokens.css) drawn as a table: each strip of the drawing is a
 * row of 3px cells, the kit's pixel, since mail clients draw no CSS gradients. Empty cells are the
 * cut corners.
 */
function bevel(painter: Painter, drawing: Bevel): string {
  const px = (role: Role | null): string =>
    `<td width="${String(KIT_PX)}" height="${String(KIT_PX)}"${painter.attrs(role ? { bg: role } : {}, `width:${String(KIT_PX)}px;height:${String(KIT_PX)}px;${NO_TEXT}`)}></td>`;
  const run = (role: Role): string =>
    `<td height="${String(KIT_PX)}"${painter.attrs({ bg: role }, `height:${String(KIT_PX)}px;${NO_TEXT}`)}></td>`;
  const side = `<td width="${String(KIT_PX)}"${painter.attrs({ bg: drawing.edge }, `width:${String(KIT_PX)}px;${NO_TEXT}`)}></td>`;
  const bottom = drawing.bottom ?? drawing.edge;
  let rows: string[];
  if (drawing.steps === 1) {
    const body = `<td${painter.attrs({ bg: drawing.fill }, drawing.cell)}>${drawing.content}</td>`;
    rows = [
      `${px(null)}${run(drawing.edge)}${px(null)}`,
      `${side}${body}${side}`,
      ...(drawing.skirt
        ? [
            `${px(drawing.skirt)}${run(bottom)}${px(drawing.skirt)}`,
            `${px(null)}${run(drawing.skirt)}${px(null)}`,
          ]
        : [`${px(null)}${run(bottom)}${px(null)}`]),
    ];
  } else {
    const body = `<td colspan="3"${painter.attrs({ bg: drawing.fill }, drawing.cell)}>${drawing.content}</td>`;
    const inner = `${px(null)}${px(drawing.edge)}${run(drawing.fill)}${px(drawing.edge)}${px(null)}`;
    rows = [
      `${px(null)}${px(null)}${run(drawing.edge)}${px(null)}${px(null)}`,
      inner,
      `${side}${body}${side}`,
      ...(drawing.skirt
        ? [
            `${px(drawing.skirt)}${px(drawing.edge)}${run(drawing.fill)}${px(drawing.edge)}${px(drawing.skirt)}`,
            `${px(null)}${px(drawing.skirt)}${run(bottom)}${px(drawing.skirt)}${px(null)}`,
            `${px(null)}${px(null)}${run(drawing.skirt)}${px(null)}${px(null)}`,
          ]
        : [inner, `${px(null)}${px(null)}${run(bottom)}${px(null)}${px(null)}`]),
    ];
  }
  const width = drawing.fullWidth ? ' width="100%"' : '';
  return `<table ${TABLE}${width} style="border-collapse:collapse;${drawing.fullWidth ? 'width:100%;' : ''}">${rows.map((cells) => `<tr>${cells}</tr>`).join('')}</table>`;
}

interface TextStyle {
  size: number;
  line: number;
  ink: Role;
  margin: string;
  extra?: string;
}

function paragraph(painter: Painter, text: string, style: TextStyle): string {
  return `<p${painter.attrs({ fg: style.ink }, `margin:${style.margin};${UI_FONT}font-size:${String(style.size)}px;line-height:${String(style.line)}px;letter-spacing:0.02em;mso-line-height-rule:exactly;${style.extra ?? ''}`)}>${escapeHtml(text)}</p>`;
}

/** The kit's label: the interface face, small, in tracked capitals. */
function label(painter: Painter, text: string, ink: Role, margin = '0'): string {
  return `<p${painter.attrs({ fg: ink }, `margin:${margin};${UI_FONT}font-size:12px;line-height:14px;letter-spacing:0.14em;text-transform:uppercase;mso-line-height-rule:exactly;`)}>${escapeHtml(text)}</p>`;
}

/** The kit's primary button: a raised small bevel in the primary roles, its label in capitals. */
function button(painter: Painter, action: MailAction): string {
  const link = `<a href="${escapeHtml(action.url)}"${painter.attrs({ fg: 'onPrimary' }, `display:block;padding:0 18px;${UI_FONT}font-size:15px;line-height:${String(BUTTON_FACE_HEIGHT)}px;letter-spacing:0.06em;text-transform:uppercase;text-decoration:none;white-space:nowrap;mso-line-height-rule:exactly;`)}>${escapeHtml(action.label)}</a>`;
  return bevel(painter, {
    steps: 1,
    skirt: 'primarySkirt',
    edge: 'primaryEdge',
    fill: 'primary',
    content: link,
    cell: `height:${String(BUTTON_FACE_HEIGHT)}px;text-align:center;`,
  });
}

/** The link the button leads to, written out in a well for a client that does not follow it. */
function backupLink(painter: Painter, url: string, backupLabel: string): string {
  const link = `<a href="${escapeHtml(url)}"${painter.attrs({ fg: 'inkBody' }, `${MONO_FONT}font-size:12px;line-height:18px;text-decoration:none;word-break:break-all;`)}>${escapeHtml(url)}</a>`;
  return (
    label(painter, backupLabel, 'ink3', '20px 0 8px 0') +
    bevel(painter, {
      steps: 1,
      edge: 'well',
      bottom: 'lineStrong',
      fill: 'inset',
      content: link,
      cell: 'padding:9px 12px 6px 12px;',
      fullWidth: true,
    })
  );
}

/**
 * The logo for each ground: the dark one shown, the light one hidden until the light scheme swaps
 * them, since cream and gold cannot be read on a light ground. With pictures off, each one's
 * alternative text is in the ink of its own ground.
 */
function logos(): string {
  const img = (ground: 'dark' | 'light', hidden: boolean): string =>
    `<img class="only-${ground}" src="${escapeHtml(frontendLink(`/img/email-logo-on-${ground}.png`))}" width="${String(LOGO_WIDTH)}" height="${String(LOGO_HEIGHT)}" alt="NAUCTO" style="${hidden ? 'display:none;max-height:0;overflow:hidden;mso-hide:all;' : 'display:block;'}width:${String(LOGO_WIDTH)}px;height:${String(LOGO_HEIGHT)}px;border:0;outline:none;${MONO_FONT}font-size:16px;letter-spacing:2px;color:${PALETTE[ground].ink};">`;
  return img('dark', false) + img('light', true);
}

/**
 * Wraps one mail's content in the Naucto frame: the app's dialog, a raised card on the dithered
 * page with the kind of mail in its head row and the button at its foot, then the footer every
 * mail shares.
 */
export function renderLayout({ locale, t }: MailTranslator, layout: MailLayout): RenderedMail {
  const backupLabel = t('layout.backupLink');
  const privacyLabel = t('layout.privacy');
  const automated = t('layout.automated');
  const home = frontendUrl();
  const homeLabel = new URL(home).host;
  const year = String(new Date().getFullYear());
  const scrim = (scheme: 'dark' | 'light'): string =>
    escapeHtml(frontendLink(`/img/email-scrim-${scheme}.png`));
  const painter = new Painter();

  const paragraphs = layout.paragraphs
    .map((text, i) =>
      paragraph(painter, text, {
        size: 14,
        line: 22,
        ink: 'ink3',
        margin: i === layout.paragraphs.length - 1 ? '0' : '0 0 8px 0',
      }),
    )
    .join('');
  const notes = layout.notes
    .map((text) =>
      paragraph(painter, text, { size: 13, line: 18, ink: 'ink3', margin: '0 0 6px 0' }),
    )
    .join('');

  const dialog =
    `<table ${TABLE} width="100%">` +
    `<tr><td${painter.attrs({ borderBottom: 'line' }, `height:${String(HEAD_ROW_HEIGHT)}px;padding:0 20px;`)}>${label(painter, layout.tag, 'goldInk')}</td></tr>` +
    `<tr><td style="padding:20px 20px 0 20px;">` +
    `<h1${painter.attrs({ fg: 'ink' }, `margin:0 0 10px 0;${DISPLAY_FONT}font-size:20px;line-height:23px;font-weight:normal;mso-line-height-rule:exactly;`)}>${escapeHtml(layout.heading)}</h1>` +
    paragraphs +
    (layout.action?.backup ? backupLink(painter, layout.action.url, backupLabel) : '') +
    `</td></tr>` +
    `<tr><td style="padding:18px 20px ${layout.action ? '0' : '14px'} 20px;">${notes}</td></tr>` +
    (layout.action
      ? `<tr><td align="right" style="padding:14px 20px 20px 20px;"><table ${TABLE} align="right"><tr><td>${button(painter, layout.action)}</td></tr></table></td></tr>`
      : '') +
    `</table>`;

  // Two links a gap apart, with nothing drawn between them: the kit's rule for two things.
  const footerLink = (href: string, text: string): string =>
    `<td style="padding:0 12px 0 0;"><a href="${escapeHtml(href)}"${painter.attrs({ fg: 'ink3' }, `${UI_FONT}font-size:12px;line-height:14px;letter-spacing:0.14em;text-transform:uppercase;text-decoration:underline;`)}>${escapeHtml(text)}</a></td>`;
  const footer =
    `<table ${TABLE} align="center" style="margin:0 auto 10px auto;"><tr>` +
    footerLink(frontendLink('/privacy'), privacyLabel) +
    footerLink(home, homeLabel) +
    `</tr></table>` +
    paragraph(painter, automated, {
      size: 12,
      line: 17,
      ink: 'ink4',
      margin: '0 auto',
      extra: `max-width:${String(CARD_WIDTH)}px;text-align:center;`,
    }) +
    paragraph(painter, `© ${year} NAUCTO`, {
      size: 12,
      line: 17,
      ink: 'ink4',
      margin: '2px 0 0 0',
      extra: 'text-align:center;',
    });

  const content =
    `<table ${TABLE} width="100%">` +
    `<tr><td align="center" background="${scrim('dark')}"${painter.attrs({ bg: 'page' }, `background-image:url('${scrim('dark')}');background-repeat:repeat;padding:36px 16px 40px 16px;`, 'scrim')}>` +
    `<table ${TABLE} width="${String(CARD_WIDTH)}" style="width:100%;max-width:${String(CARD_WIDTH)}px;">` +
    `<tr><td style="padding:0 0 18px 0;">${logos()}</td></tr>` +
    `<tr><td>${bevel(painter, { steps: 2, skirt: 'skirt', edge: 'lineStrong', fill: 'panel', content: dialog, fullWidth: true })}</td></tr>` +
    `</table></td></tr>` +
    `<tr><td align="center" style="padding:22px 16px 32px 16px;">${footer}</td></tr>` +
    `</table>`;
  const page = painter.attrs({ bg: 'page' });
  const body = painter.attrs({ bg: 'page' }, 'margin:0;padding:0;');

  const html =
    `<!DOCTYPE html><html lang="${locale}" xmlns="http://www.w3.org/1999/xhtml"><head>` +
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    // Dark first: told to clients so they do not invert it, and that it has a light scheme.
    `<meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light">` +
    `<title>${escapeHtml(layout.subject)}</title>` +
    `<!--[if mso]><style>table,td{font-family:Verdana,Arial,sans-serif!important}</style><![endif]-->` +
    `<style>` +
    // Ticketing with the metrics tokens.css gives it, so its capitals sit where the kit's do.
    `@font-face{font-family:'Ticketing';src:url("${frontendLink('/fonts/Ticketing.ttf')}") format('truetype');font-weight:normal;font-style:normal;size-adjust:125%;ascent-override:86%;descent-override:20%;line-gap-override:0%}` +
    `@font-face{font-family:'Datasaur';src:url("${frontendLink('/fonts/hd44780-variable.ttf')}") format('truetype');font-weight:normal;font-style:normal}` +
    `@font-face{font-family:'HD44780 Mono';src:url("${frontendLink('/fonts/hd44780-mono.ttf')}") format('truetype');font-weight:normal;font-style:normal}` +
    `body{margin:0;padding:0;-webkit-font-smoothing:none}a{text-decoration:underline}` +
    painter.lightScheme(scrim('light')) +
    `</style></head>` +
    `<body${body}>` +
    `<span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;">${escapeHtml(layout.preheader)}${PREHEADER_FILLER}</span>` +
    `<table ${TABLE} width="100%"${page}><tr><td align="center">${content}</td></tr></table>` +
    `</body></html>`;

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
