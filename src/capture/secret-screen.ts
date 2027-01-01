// src/capture/secret-screen.ts
//
// Removes known secret shapes from session text before a model sees it, and
// tells the worker whether an extracted claim still carries one. It recognises
// published token formats and values assigned to secret-like names. It is not a
// guarantee: a password written in plain prose has no shape to match.

import { err, ok, type Result } from "../frontmatter/types.js";

export interface ScreenResult {
  text: string;
  /** Number of replacements per kind. Never carries the matched value. */
  found: Record<string, number>;
}

// Whole-match patterns, applied in order. Every repetition is over a single
// character class so matching stays linear on hostile input.
const SHAPES: ReadonlyArray<readonly [kind: string, pattern: RegExp]> = [
  [
    "private-key",
    // An unterminated block (a truncated paste) is removed to the end.
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  ],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{16,}/g],
  ["openai-key", /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/g],
  ["stripe-key", /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["aws-key-id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g],
  ["slack-token", /\bxox[a-z]-[A-Za-z0-9-]{10,}|\bxapp-[A-Za-z0-9-]{10,}/g],
  ["slack-webhook", /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g],
  ["google-key", /\bAIza[A-Za-z0-9_-]{30,}/g],
  ["1password-token", /\bops_[A-Za-z0-9_-]{40,}/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{30,}/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
];

// scheme://user:password@host — keeps the user and host. The password runs to the
// last "@" before the path, since it may contain one itself.
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{0,100}:)([^\s/]{1,200})(@)/gi;

const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi;

// A secret-like name, then ":" or "=", then a value. The name may be quoted
// (JSON) and may carry a prefix or suffix (DB_PASSWORD, secret_key). "tokens"
// is left out: max_tokens and the like are model settings.
const ASSIGNMENT =
  /((?:password|passwd|passphrase|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_-]{0,30}["'`]?\s{0,3}[:=]\s{0,3})("[^"\n]{1,500}"|'[^'\n]{1,500}'|`[^`\n]{1,500}`|[^\s"'`,;]{1,500})/gi;

// The same names with a list or object after them. Everything up to the closing
// bracket goes, since any of it may be the secret. Quoted text and one nested
// level are stepped over, so a bracket inside them does not end the match.
const BRACKETED =
  /((?:password|passwd|passphrase|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_-]{0,30}["'`]?\s{0,3}[:=]\s{0,3})[[{(](?!REDACTED )(?=\s{0,200}[^\s\]})])(?:"[^"]{0,500}"|'[^']{0,500}'|[[{(][^\]})]{0,500}[\]})]|[^\]})]){0,500}[\]})]?/gi;

// Values that name where a secret lives rather than being one, or that an earlier
// pattern already replaced. The whole value must match: "$3cr3t" and "[abc123]"
// only look like references from their first character.
const REFERENCE =
  /^["'`]?(?:\$[A-Z_][A-Z0-9_]*|\$\{\w+\}?|\$\(\w*|<[A-Za-z _-]+>|[[{(]+|\[REDACTED|op:\/\/.*|process\.env.*|os\.environ.*)["'`]?[.!?)\]}]*$/;

const LITERAL = /^["'`]?(?:true|false|null|none|undefined)["'`]?[.!?)\]}]*$/i;

/** Replace every known secret shape in `text`. Never returns the input on error. */
export function screenSecrets(text: string): Result<ScreenResult, Error> {
  try {
    const found: Record<string, number> = {};
    const hit = (kind: string): string => {
      found[kind] = (found[kind] ?? 0) + 1;
      return `[REDACTED ${kind}]`;
    };
    let out = text;
    for (const [kind, pattern] of SHAPES) out = out.replace(pattern, () => hit(kind));
    out = out.replace(URL_CREDENTIALS, (_m, before: string, _secret: string, at: string) => {
      return `${before}${hit("url-credential")}${at}`;
    });
    out = out.replace(BEARER, (_m, before: string) => `${before}${hit("bearer-token")}`);
    out = out.replace(BRACKETED, (_m, before: string) => `${before}${hit("assigned-secret")}`);
    out = out.replace(ASSIGNMENT, (whole: string, before: string, value: string) => {
      // An ordinary word after "token: " goes too: "secret: swordfish" looks the same.
      return REFERENCE.test(value) || LITERAL.test(value)
        ? whole
        : `${before}${hit("assigned-secret")}`;
    });
    return ok({ text: out, found });
  } catch {
    // The message is fixed: an engine error could quote the text.
    return err(new Error("secret screen failed"));
  }
}
