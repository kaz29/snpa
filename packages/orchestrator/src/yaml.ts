import { t } from "@snpa/common";
import { readFileSync } from "node:fs";
import { YAMLParseError, parse } from "yaml";

/**
 * 設定の YAML を読む。JSON も読める。ファイルを読めなければ、そのエラーをそのまま投げる。
 * yaml のエラーと警告の文には、設定に書かれた値が入る。トークンを誤って書いた場合に備え、元の文は出さない。
 */
export function readYaml(path: string): unknown {
  const text = readFileSync(path, "utf8");
  try {
    return parse(text, { logLevel: "error" });
  } catch (e) {
    throw new Error(yamlMessage(e));
  }
}

function yamlMessage(e: unknown): string {
  if (!(e instanceof YAMLParseError)) return t("YAML として読めません。エイリアス（* で始まる値）を使っているなら、参照先があるかを確かめてください", "Cannot read it as YAML. If you use aliases (values starting with *), check that their targets exist");
  const at = e.linePos?.[0];
  return t(`YAML の文法の誤りです${at ? `。${at.line} 行目の ${at.col} 文字目の近くを確かめてください` : ""}（${e.code}）`, `YAML syntax error${at ? `. Check near line ${at.line}, column ${at.col}` : ""} (${e.code})`);
}
