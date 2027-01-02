import { EXIT_CODES } from "./exit-codes.js";

/* 言語の決定と、利用者に見える文の切り替え（docs/i18n.md） */

export type Lang = "ja" | "en";

/** 環境変数から言語を決める。SNPA_LANG が ja でも en でもなければ例外 */
export function detectLang(env: NodeJS.ProcessEnv): Lang {
  const explicit = env.SNPA_LANG;
  if (explicit === "ja" || explicit === "en") return explicit;
  if (explicit) {
    const value = JSON.stringify(explicit);
    // i18n-ignore: 言語が決まらないので、両方の言語で示す
    throw new Error(`SNPA_LANG の値が不正です: ${value}。ja か en を指定するか、SNPA_LANG を消してください。\nInvalid SNPA_LANG: ${value}. Set it to ja or en, or unset it.`);
  }
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  return /^ja($|[_.-])/.test(locale) ? "ja" : "en";
}

// 起動時に 1 回だけ決める。後の import で t() が呼ばれても決まっているように、読み込みの時点で決める
const current = ((): Lang => {
  try {
    return detectLang(process.env);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(EXIT_CODES.failed_fatal);
  }
})();

/** 起動時に決めた言語の文を返す */
export const t = (ja: string, en: string): string => (current === "ja" ? ja : en);

/** doctor の出力で、注意の行の先頭に付ける印。orchestrator は、どちらの言語で書かれていても読む（docs/contract.md） */
// i18n-ignore: 両方の言語で読むための値
export const DOCTOR_WARN = { ja: "注意", en: "WARN" } as const;
