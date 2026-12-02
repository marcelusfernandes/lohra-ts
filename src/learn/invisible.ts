// Issue #1009: a character a reader of the note does not see. Format and
// default-ignorable characters, private use, lone surrogates, line and
// paragraph separators, the braille blank, and C0/C1 controls other than
// tab, newline, and CR. An emoji joiner and a joiner a script needs between
// letters stay text.

const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;
const KEYCAP_BASE = /^[0-9#*]$/u;
const JOINER_SCRIPT =
  /^[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}]$/u;
const JOINER_BEFORE = /^[\p{L}\p{M}]$/u;
const JOINER_AFTER = /^\p{L}$/u;
const ZWNJ = "\u200c";
const ZWJ = "\u200d";
const VS16 = "\ufe0f";
const KEYCAP = "\u20e3";

function allowedHidden(chars: readonly string[], index: number): boolean {
  const ch = chars[index] ?? "";
  const before = chars[index - 1] ?? "";
  const after = chars[index + 1] ?? "";
  if (ch === "\t" || ch === "\n" || ch === "\r") return true;
  if (ch === VS16) return PICTOGRAPH.test(before) || (KEYCAP_BASE.test(before) && after === KEYCAP);
  if (ch !== ZWJ && ch !== ZWNJ) return false;
  if (
    JOINER_BEFORE.test(before) &&
    JOINER_AFTER.test(after) &&
    JOINER_SCRIPT.test(before) &&
    JOINER_SCRIPT.test(after)
  ) {
    return true;
  }
  if (ch !== ZWJ || !PICTOGRAPH.test(after)) return false;
  return (
    PICTOGRAPH.test(before) ||
    EMOJI_MODIFIER.test(before) ||
    (before === VS16 && PICTOGRAPH.test(chars[index - 2] ?? ""))
  );
}

/** The first hidden character's code point, or null when the text is visible. */
export function hiddenCharacter(text: string): { readonly code: number } | null {
  if (!HIDDEN.test(text)) return null;
  const chars = Array.from(text);
  for (const [index, ch] of chars.entries()) {
    if (!HIDDEN.test(ch) || allowedHidden(chars, index)) continue;
    return { code: ch.codePointAt(0) ?? 0 };
  }
  return null;
}
