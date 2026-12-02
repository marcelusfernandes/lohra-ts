// Issue #1009: shapes a note must not hold. The match itself is never returned,
// so a refusal cannot echo the credential. Host-named secret values are #1010.

const SHAPES: readonly (readonly [string, RegExp])[] = [
  ["AWS access key", /(?:AKIA|ASIA)[0-9A-Z]{16}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["private key", /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/],
  ["GitHub token", /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}/],
  ["sk- key", /(?:^|[^A-Za-z0-9])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/],
  ["Slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ["JSON web token", /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["URL with a password", /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i],
];

/** The kind of credential shape in `text`, or null. Never the matched text. */
export function secretShape(text: string): string | null {
  for (const [kind, pattern] of SHAPES) {
    if (pattern.test(text)) return kind;
  }
  return null;
}
