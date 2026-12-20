/**
 * A game's size is the byte count of its saved document as stored, never what the document holds:
 * the Backend knows nothing of the game format and does not decode it. The editor measures the
 * same encoded document against the same cap, so both ends agree on the figure.
 */

/**
 * Ceiling, in bytes (4 MiB), on the stored document of a game that is released. It is set well
 * above what a game holds because the stored document carries the editor's per-entry overhead:
 * every sprite pixel is its own entry of about 20 bytes, so art weighs far more stored than drawn.
 */
export const PROJECT_CONTENT_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Ceiling, in bytes (16 MiB), on an uploaded document. Saving is not held to the release cap, so a
 * game that outgrew it is kept while its author trims it; this only bounds what a request stores.
 */
export const PROJECT_BLOB_MAX_BYTES = 16 * 1024 * 1024;
