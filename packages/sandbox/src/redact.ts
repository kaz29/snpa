/** 値を隠す環境変数の名前 */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY/i;
/** 環境変数に無くても、形で秘密情報と分かるもの */
const SECRET_SHAPES = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /(?<=:\/\/)[^\s/:@]+:[^\s/@]+(?=@)/g, // URL に埋め込まれた認証情報
  /[\w-]{4}(?=\[hidden\])/g, // pnpm は、認証に失敗するとトークンの先頭 4 文字を出す
];
/** これより短い値は、無関係な文字列まで隠してしまうので対象にしない */
const MIN_LENGTH = 8;
const MASK = "***";

export type Redact = <T>(value: T) => T;

/** 名前からは秘密情報と分からない値（registries と composerAuth の認証情報）。作成済みの関数でも伏せる */
const registered = new Set<string>();
export const hideSecrets = (values: string[]) => values.forEach((v) => v.length >= MIN_LENGTH && registered.add(v));

/** 途中で切った文字列の末尾で、秘密情報の断片が残りうる長さ。形で見分けるもの（SECRET_SHAPES）もあるので、余裕を持たせる */
export const fragmentLength = () => Math.max(1_024, ...[...registered].map((v) => v.length));

/** 秘密情報を伏せる関数を作る。オブジェクトや配列は中の文字列をすべて処理する。 */
export function createRedactor(env: NodeJS.ProcessEnv = process.env): Redact {
  const secrets = Object.entries(env)
    .filter(([name, v]) => SECRET_NAME.test(name) && v && v.length >= MIN_LENGTH)
    .map(([, v]) => v!);

  const text = (s: string) => {
    // 一方が他方を含むとき、長いほうを残さないよう、長い順に置き換える
    for (const v of [...secrets, ...registered].sort((a, b) => b.length - a.length)) s = s.replaceAll(v, MASK);
    for (const re of SECRET_SHAPES) s = s.replace(re, MASK);
    return s;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return text(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk as Redact;
}
