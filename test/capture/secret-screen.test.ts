import { describe, expect, it } from "vitest";
import { screenSecrets } from "../../src/capture/secret-screen.js";

const run = (text: string) => {
  const r = screenSecrets(text);
  if (!r.ok) throw r.error;
  return r.value;
};
const A = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z";

// Assembled at run time so the repo holds no string that looks like a live key.
const SECRETS: Array<[kind: string, secret: string]> = [
  ["anthropic-key", `sk-ant-${"api03-"}${A}`],
  ["openai-key", `sk-${"proj-"}${A}`],
  ["stripe-key", `sk_${"live"}_${A}`],
  ["aws-key-id", `AKIA${"ABCDEFGH12345678"}`],
  ["github-token", `ghp_${A}${"abcd"}`],
  ["github-token", `github_${"pat"}_${A}`],
  ["slack-token", `xoxb-${"1234567890"}-${A}`],
  ["slack-token", `xapp-${"1-A012"}-${A}`],
  ["slack-webhook", `https://hooks.slack.com/${"services"}/T000/B000/${A}`],
  ["google-key", `AIza${A}abc`],
  ["1password-token", `ops_${A}${A}`],
  ["npm-token", `npm_${A}abcd`],
  ["jwt", `eyJhbGciOiJI.${"eyJzdWIiOiIx"}.${A}`],
];

describe("screenSecrets", () => {
  it.each(SECRETS)("removes a %s", (kind, secret) => {
    const r = run(`before ${secret} after`);
    expect(r.text).toBe(`before [REDACTED ${kind}] after`);
    expect(r.found).toEqual({ [kind]: 1 });
  });

  it("removes a whole private key block, and an unterminated one to the end", () => {
    const head = `-----BEGIN RSA ${"PRIVATE"} KEY-----\nMIIabc\nDEF+/=\n`;
    const block = `${head}-----END RSA ${"PRIVATE"} KEY-----`;
    expect(run(`a\n${block}\nb`).text).toBe("a\n[REDACTED private-key]\nb");
    expect(run(`a\n${head}`).text).toBe("a\n[REDACTED private-key]");
  });

  it("keeps the user and host around a password in a URL", () => {
    const r = run("use postgres://app:s3cr3t@db.local/main now");
    expect(r.text).toBe("use postgres://app:[REDACTED url-credential]@db.local/main now");
  });

  it.each([
    ["password = hunter2", "hunter2"],
    ["password: hunter2", "hunter2"],
    ["DB_PASSWORD=correcthorse", "correcthorse"],
    ["db_password: correcthorse", "correcthorse"],
    ["secret: swordfish", "swordfish"],
    ["PASSWORD=$3cr3tValue!", "3cr3tValue"],
    ["password: $ecretvalue", "ecretvalue"],
    ["token: [abc123secret]", "abc123secret"],
    ["token: {abc123secret}", "abc123secret"],
    ["secret=<abc123secret", "abc123secret"],
    ["password=nonesuch-9", "nonesuch-9"],
    ['password: ["hunter2"]', "hunter2"],
    ['"api_key": [ "plainword" ]', "plainword"],
    ['secret: {"value": "plainword"}', "plainword"],
    ["secret: {value: plainword}", "plainword"],
    ['passwords = [\n    "one]word",\n    "plainword"\n]', "plainword"],
    ['secret: {"a": {"b": 1}, "c": "plainword"}', "plainword"],
    ["postgres://admin:p@ssw0rd@123@db.host/app", "ssw0rd"],
    ['{"api_key": "plainword"}', "plainword"],
    ["export SECRET_KEY='two words'", "two words"],
    [`Authorization: Bearer ${A}`, A],
  ])("removes the value in %s", (text, secret) => {
    const r = run(text);
    expect(r.text).not.toContain(secret);
    expect(Object.values(r.found)).toEqual([1]);
  });

  it.each([
    "we changed the password policy",
    "password: $DB_PASSWORD",
    "password: $" + "{db_password}, token=$(op read x)",
    "token: <your-token>, secret: none.",
    '"credentials": {',
    "credentials: {}, secret = []",
    "password: None, token = True, secret: NULL",
    "tokens: [1, 2]",
    "max_tokens: 4096, budget_tokens=1024",
    "api_key = process.env.API_KEY",
    "token=op://Vault/item/field",
    "commit 1b2faa3c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a",
    "id 363a3951-92c9-45ce-84e9-7e77bac96b6a",
    "see src/consolidate/supersession.ts:120 and http://localhost:8080/a@b",
    "the risk-assessment-for-the-new-billing-service page",
  ])("leaves %s alone", (text) => {
    expect(run(text)).toEqual({ text, found: {} });
  });

  it("counts a secret once when its name and its shape both match", () => {
    const r = run(`token=npm_${A}abcd`);
    expect(r).toEqual({ text: "token=[REDACTED npm-token]", found: { "npm-token": 1 } });
  });

  it("returns a fixed error, never the text, when screening throws", () => {
    const r = screenSecrets({
      replace: () => {
        throw new Error("hunter2");
      },
    } as unknown as string);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toBe("secret screen failed");
  });

  it("stays fast on long hostile input", () => {
    const started = Date.now();
    for (const s of [
      "password",
      "a:",
      "-----BEGIN PRIVATE KEY-----",
      "eyJaaaaaaaaa.",
      "x://",
      "sk-",
      "password:[",
      'password:["',
      "password:[(",
    ]) {
      run(s.repeat(200_000 / s.length));
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
