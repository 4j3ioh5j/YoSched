/**
 * Card #993 P3b: "Don't import" for a code or a name YoSched could not read. Sent as the value in this
 * upload's codes / names maps (normalized text → this), it means "never read this text in this merge",
 * not even through a remembered pairing (review #7102: leaving it out falls back to the remembered one).
 * No shift type or staff id can take this form, so a server without P3b refuses it ("no longer exists")
 * instead of reading the cells.
 */
export const MERGE_SKIP = "!skip";
