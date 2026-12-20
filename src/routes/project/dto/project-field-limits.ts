/**
 * Limits a project is held to.
 *
 * The text and tag limits cap abusive or accidental "infinite" input. They are enforced
 * server-side via `class-validator` on the create/update DTOs (the source of truth) and mirrored in
 * the Frontend inputs for UX.
 */
export const PROJECT_NAME_MAX_LENGTH = 25;
export const PROJECT_SHORT_DESC_MAX_LENGTH = 50;
export const PROJECT_LONG_DESC_MAX_LENGTH = 300;
/** Tags a project carries; a tag filter reads no more than this many either. */
export const PROJECT_MAX_TAGS = 12;
/**
 * Characters of one tag. A longer tag is cut rather than refused on every path that writes tags,
 * so a project that already holds a longer one still saves.
 */
export const PROJECT_TAG_MAX_LENGTH = 32;
/**
 * Bytes of one text field of a multipart import: far above the longest text a project holds, far
 * below the megabyte a multipart parser lets through by default.
 */
export const PROJECT_IMPORT_FIELD_MAX_BYTES = 16 * 1024;

/** A colour as the API takes it, in either case; it is stored and answered in lower case. */
export const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * A cover is cut to the label of a disk, which is 5:4: twice a 225×180 window on the game's
 * 320×180 screen, so pixel art stays whole. A smaller picture of that shape is taken too.
 */
export const PROJECT_COVER_WIDTH = 450;
export const PROJECT_COVER_HEIGHT = 360;

/**
 * A clip is some 25 seconds of the game framed as a cover is, at 450×360 and without sound: the
 * size leaves room for a busy screen at the bitrate a browser records at.
 */
export const PROJECT_CLIP_MAX_BYTES = 4 * 1024 * 1024;
/** The two containers a browser records in. */
export const PROJECT_CLIP_TYPES = /^video\/(webm|mp4)$/;

/** Versions a project keeps, autosaves and named ones together, when `S3_MAX_VERSIONS` is unset. */
export const PROJECT_DEFAULT_MAX_VERSIONS = 24;
