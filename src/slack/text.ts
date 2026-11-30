// A leaf module: views.ts and inbound.ts both need it, and neither may import the other for it.
/**
 * Clean text from Slack so it is only ever data: decode Slack's entity escapes, remove mention and
 * broadcast syntax, control and format characters, and limit the length.
 */
export function sanitizeSlackText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\p{Cf}/gu, '')
    .replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<[@!#][^>]*>/g, '[mention]')
    .replace(/@(?:everyone|here|channel)\b/gi, '[mention]')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim()
    .slice(0, max)
    .trim();
}
