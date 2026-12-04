/**
 * Lengths in characters as a person sees them: Unicode code points, so an
 * emoji counts once, not as its two UTF-16 units. The welcome message is
 * limited this way in the editor and on every server path (issue 2701); a
 * native maxlength would count UTF-16 units and stop at half as many emoji.
 */
export const WELCOME_MESSAGE_MAX = 10000;

/** `text` cut to at most `max` code points, never inside a surrogate pair. */
export function clampCodePoints(text: string, max: number): string {
  let count = 0;
  let end = 0;
  for (const ch of text) {
    if (count === max) return text.slice(0, end);
    count += 1;
    end += ch.length;
  }
  return text;
}
