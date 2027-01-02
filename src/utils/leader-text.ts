/**
 * A name or a description written by the leader of a vault, made safe to print as plain text: control, format, private-use
 * and unassigned characters dropped, every kind of space made one, the em dash made a hyphen, the URL scheme dropped (it is
 * never a link). The words are the leader's.
 */
export function leaderText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\u2014/g, '-')
    .replace(/https?:\/\//gi, '')
    .replace(/[\s\p{Z}]+/gu, ' ')
    .replace(/[\p{C}\ufffd]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}
