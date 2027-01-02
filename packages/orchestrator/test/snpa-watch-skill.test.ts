import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/* スキルの手順は自動で動かせないので、仕様で決めた扱いが手順と文書に書かれているかを確かめる。
   言い回しは縛りすぎないように、同じ行に要点がそろっているかで見る */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8").replaceAll("**", "");
const skill = () => read(".claude/skills/snpa-watch/SKILL.md");

/** すべての条件に当てはまる行が 1 つはある */
function assertLine(text: string, ...patterns: RegExp[]) {
  assert.ok(
    text.split("\n").some((line) => patterns.every((p) => p.test(line))),
    `次をすべて含む行がありません: ${patterns.join(" と ")}`,
  );
}

/** 見出しが heading で始まる節（次の見出しまで） */
function section(heading: string): string {
  const found = skill().split(/^#{2,4} /m).find((s) => s.startsWith(heading));
  assert.ok(found, `「${heading}」の節がありません`);
  return found;
}

const RUN = /run（`(?:[^`\/]+\/)?issue-\d+`/;
const TEXT_MODE = /文章/;
const DEFER = /あとで決める/;

describe("snpa-watch のスキル: 質問ダイアログ", () => {
  it("質問は AskUserQuestion で示し、使えない環境では文章で聞く", () => {
    assert.match(skill(), /AskUserQuestion/);
    assertLine(skill(), /AskUserQuestion/, /使えない/, TEXT_MODE);
  });

  it("質問の文に、run、質問の ID、決めること、影響を書く", () => {
    assertLine(section("ダイアログで聞く"), /質問の文/, RUN, /ID/, /何を決めるか/, /影響/);
  });

  it("回答案には「AI の回答案」と付けて推測を含むことを書き、回答案が無いか空なら出さない", () => {
    assertLine(skill(), /AI の回答案/, /推測/);
    assertLine(skill(), /回答案/, /空/, /出さない|入れない|足さない/);
  });

  it("Claude が考えた選択肢は足さず、「Recommended」も付けない", () => {
    assertLine(skill(), /選択肢/, /足さない|加えない/, /Claude|自分/);
    assertLine(skill(), /Recommended/, /付けない|書かない/);
  });
});

describe("snpa-watch のスキル: 候補の数と、文章への切り替え", () => {
  it("候補が 3 個以下なら「あとで決める」を足す", () => {
    assertLine(skill(), /3\s*個以下|1\s*[〜～]\s*3\s*個/, DEFER);
  });

  it("候補が 4 個以上なら「あとで決める」を足さず、「Other」に「あとで」と書けることを知らせる", () => {
    assertLine(skill(), /4\s*個/, DEFER);
    assertLine(skill(), /Other/, /「あとで」/);
  });

  // 条件の行だけでは、当てはまったときの扱いが消えても気づけないので、切り替えの指示より後ろに並ぶことを見る
  const switchConditions = () => {
    const [, conditions] = section("ダイアログか文章かを決める").split(/^.*ダイアログを使わず.*全体を文章に切り替える.*$/m);
    assert.ok(conditions, "停止全体を文章に切り替える指示がありません");
    return conditions;
  };

  it("候補が 0 個の質問があれば、停止全体を文章にする", () => {
    assertLine(switchConditions(), /^- .*候補が\s*0\s*個/);
  });

  it("候補が 5 個以上の質問があれば、停止全体を文章にする", () => {
    assertLine(switchConditions(), /^- .*候補が\s*5\s*個以上/);
  });

  it("質問が 5 件以上の停止は、ダイアログを分けずに文章にする", () => {
    assertLine(switchConditions(), /^- .*質問が\s*5\s*(件|問)以上/);
    assert.doesNotMatch(skill(), /5\s*(件|問)以上[^。\n]*分けて(出す|聞く)/);
  });

  it("長くて条件や影響が落ちるときは、削らずに文章にする", () => {
    assertLine(skill(), /長/, /削|落ち/);
  });

  it("文章に切り替えたときは、切り替えたことと理由を伝える", () => {
    assertLine(skill(), /切り替え/, /理由/);
  });
});

describe("snpa-watch のスキル: 渡す全文と確認", () => {
  it("snpa の選択肢を選んだら、名前をもとに 1 文にする", () => {
    assertLine(skill(), /label|名前/, /(1|１)\s*文/);
  });

  it("回答案を選んだら、回答案の文をそのまま使う", () => {
    assertLine(skill(), /回答案の(文|全文)を(そのまま|変えずに)/);
  });

  it("確認では「この内容で渡す」と「あとで決める」を選ばせ、「Other」で直したらもう一度確認する", () => {
    assertLine(skill(), /この内容で渡す/);
    assert.match(skill(), DEFER);
    assertLine(skill(), /もう一度|再度/, /確認/);
  });

  it("確認の質問の文に、run、resume / abort、全文、指示をすべて書く", () => {
    assertLine(section("確認と書き換え"), /質問の文/, RUN, /resume/, /abort/, /全文/, /指示/);
  });

  it("確認を省けるのは、ダイアログを使わず文章で返事をしたときだけ", () => {
    const lines = skill().split("\n").filter((l) => /確認(を重ねなくて|を省いて|は省いて|を省け|は不要|は要らない)/.test(l));
    assert.ok(lines.length > 0, "確認を省ける条件が書かれていません");
    for (const line of lines) assert.match(line, /ダイアログを使わ/);
  });

  it("「あとで決める」が 1 問でもあれば何も渡さず、resume にも abort にもしない", () => {
    assertLine(skill(), /(1|１)\s*(問|件|つ)でも/, /渡さない/);
    assertLine(skill(), DEFER, /resume/, /abort/);
  });

  it("ダイアログを閉じた、時間切れ、空の答えは、返事が無いものとして扱う", () => {
    assertLine(skill(), /閉じ/, /時間切れ/, /空/);
  });

  it("質問の無い停止は、使える回答と「あとで決める」を選択肢にする", () => {
    assertLine(section("質問の無い停止"), /使える回答/, DEFER);
  });

  it("質問の無い停止でも、質問の文に run と止まった理由を書く", () => {
    assertLine(section("質問の無い停止"), /質問の文/, RUN, /止まった理由/);
  });

  it("停止の PushNotification は、ダイアログより先に送る", () => {
    assertLine(skill(), /PushNotification/, /ダイアログ/, /先|前/);
  });

  it("選択肢の文は snpa reply の表示から取り、runs/ の JSON を直接読まない", () => {
    assertLine(skill(), /JSON/, /直接読まない/);
  });

  it("停止の番号の確かめ直しと、シェルの引用の決まりは残る", () => {
    assertLine(skill(), /渡す直前/, /番号/);
    assertLine(skill(), /単一引用符/);
  });
});

describe("snpa-watch のスキル: snpa のコマンドで動かす", () => {
  // 配布物を作るときに「node packages/cli/bin/snpa.mjs」を「snpa」に置き換えるので、原本はこの形で書く
  it("見張りは snpa watch で動かし、snpa を入れていないリポジトリの中でも使える", () => {
    assert.match(skill(), /^SNPA_LANG=ja node packages\/cli\/bin\/snpa\.mjs watch '<runsRoot>' 2>&1$/m);
    assert.match(skill(), /--since <時刻>/);
    assert.doesNotMatch(skill(), /watch\.mjs/);
    assert.ok(!existsSync(join(ROOT, ".claude/skills/snpa-watch/watch.mjs")), "watch.mjs が残っています");
  });

  it("clone を前提にした文と、置き換えた後に残る packages/ の記述が無い", () => {
    assert.doesNotMatch(skill(), /このリポジトリの直下で動かす。/);
    assert.doesNotMatch(skill().replaceAll("node packages/cli/bin/snpa.mjs", "snpa"), /packages\//);
  });
});

describe("snpa-watch のスキル: Claude Code の sandbox", () => {
  it("読むだけのコマンドは sandbox の中で動かし、書く resume と abort は、書けない場所なら初めから外で動かす許可を求める", () => {
    assertLine(section("渡す\n"), /watch/, /reply/, /sandbox の中/);
    assertLine(section("渡す\n"), /resume/, /abort/, /書けない/, /初めから/, /sandbox の外/, /許可/);
  });
});

describe("snpa-watch のスキル: 文書", () => {
  it("packages/cli/README.md に、書き出し方、使い方、版を上げたときの書き出し直しがある", () => {
    const readme = read("packages/cli/README.md");
    assert.match(readme, /snpa skill install/);
    assert.match(readme, /--user/);
    assert.match(readme, /\/snpa-watch/);
    assert.match(readme, /snpa watch/);
    assertLine(readme, /版/, /--force/);
  });

  it("human-loop.md と AGENTS.md が、書き出して使う方法に合っている", () => {
    assert.match(read("docs/human-loop.md"), /snpa skill install/);
    assert.doesNotMatch(read("docs/human-loop.md"), /watch\.mjs/);
    assert.match(read("AGENTS.md"), /snpa-watch/);
  });

  it("docs/decisions/ に、プラグインで配らない理由を含む決定がある", () => {
    const names = readdirSync(join(ROOT, "docs/decisions")).filter((n) => /^D198-[a-z0-9-]+\.md$/.test(n));
    assert.ok(names.length > 0, "docs/decisions/D198-*.md がありません");
    const text = names.map((n) => read(`docs/decisions/${n}`)).join("\n");
    assert.match(text, /D48/);
    assert.match(text, /プラグイン/);
    assert.match(text, /版/);
  });

  it("human-loop.md の「Claude に取り次がせる」に、ダイアログで選んで確認する流れがある", () => {
    const section = read("docs/human-loop.md").split(/^## /m).find((s) => s.startsWith("Claude に取り次がせる"));
    assert.ok(section);
    assert.match(section, /AskUserQuestion|質問ダイアログ/);
    assert.match(section, /確認/);
    assert.match(section, DEFER);
    assert.match(section, TEXT_MODE);
  });

  it("decisions.md に、スキルだけで行う理由と、確認で書き換える理由がある", () => {
    const rows = read("docs/decisions.md")
      .split("\n")
      .filter((l) => /^\| D\d+ \|/.test(l) && /AskUserQuestion|質問ダイアログ/.test(l))
      .join("\n");
    assert.ok(rows, "質問ダイアログの決定がありません");
    assert.match(rows, /スキル/);
    assert.match(rows, /本体|契約|--answer/);
    assert.match(rows, /書き換え/);
  });
});

describe("snpa-watch のスキル: 回答案が作られないとき（docs/specs/issue-227.md）", () => {
  it("「回答案を作れなかった」と「回答案なし」では、待たずに、回答案なしで質問を人に伝える", () => {
    const notify = section("2. 知らせる");
    assertLine(notify, /回答案を作れなかった|回答案は作れなかった/, /回答案なし/, /待たず/, /手順 3|伝える/);
  });

  it("docs/human-loop.md の見張りの説明にも書く", () => {
    const doc = read("docs/human-loop.md");
    assertLine(doc, /作れなかった/, /待たず/);
  });
});

describe("snpa-watch のスキル: --all（docs/specs/issue-236.md）", () => {
  it("引数で --all と --projects-dir を受け付け、watch --all と reply --all を使う。<runsRoot> の使い方も残す", () => {
    assertLine(skill(), /^argument-hint:/, /<runsRoot>/, /--all/, /--projects-dir/);
    assert.match(skill(), /^SNPA_LANG=ja node packages\/cli\/bin\/snpa\.mjs watch --all\b.*2>&1$/m);
    assert.match(skill(), /^SNPA_LANG=ja node packages\/cli\/bin\/snpa\.mjs reply --all\b/m);
    assert.match(skill(), /^SNPA_LANG=ja node packages\/cli\/bin\/snpa\.mjs watch '<runsRoot>' 2>&1$/m);
    assert.match(skill(), /^SNPA_LANG=ja node packages\/cli\/bin\/snpa\.mjs reply '<runsRoot>'$/m);
  });

  it("引数にプロジェクトの置き場を渡されたら、--all --projects-dir として扱う", () => {
    assertLine(skill(), /置き場/, /--all --projects-dir/);
  });

  it("報告、ダイアログ、確認、通知のすべてで、run を <プロジェクト>/issue-<N> と書く", () => {
    assertLine(skill(), /<プロジェクト>\/issue-<N>/, /報告/, /ダイアログ/, /確認/, /通知/);
  });

  it("回答は「答えるには」の runsRoot に渡し、直前の確認も同じ runsRoot の snpa reply で行う", () => {
    assertLine(skill(), /答えるには/, /runsRoot/, /渡す/);
    assertLine(skill(), /渡す直前/, /同じ `?<?runsRoot>?`?/, /番号/);
  });

  it("runsRoot が無くなった、読めない、再開した行は、プロジェクト名を付けて人に伝え、見張りを続ける", () => {
    const notify = section("2. 知らせる");
    assertLine(notify, /runsRoot/, /無くなりました|無くなった/, /プロジェクト/, /続け/);
    assert.match(notify, /読めません|読めない/);
    assert.match(notify, /再開/);
  });

  it("PushNotification の決まりにも --all の形を書き、プロジェクト名は通知に入れてよいとする", () => {
    assertLine(section("2. 知らせる"), /PushNotification/, /<プロジェクト>\/issue-<N>/, /種類/);
    assertLine(section("守ること"), /通知に書かない/, /プロジェクト名/, /よい/);
  });

  it("runsRoot が見えない間に動かし直すときは、戻ったと確かめるまで --since を進めない", () => {
    assertLine(section("1. 見張る"), /無くなりました/, /読めません/, /戻った/, /--since/, /進めない/);
  });

  it("使い方を書いた文書に watch --all と reply --all があり、決定が docs/decisions/ にある", () => {
    for (const path of ["packages/cli/README.md", "docs/human-loop.md"]) {
      assert.match(read(path), /watch --all/, path);
      assert.match(read(path), /reply --all/, path);
    }
    assert.ok(readdirSync(join(ROOT, "docs/decisions")).some((n) => /^D236-[a-z0-9-]+\.md$/.test(n)), "docs/decisions/D236-*.md がありません");
  });
});

describe("runs/ を読むスキル: AI が書ける work/ を読まない", () => {
  const text = () => read(".claude/skills/snpa-watch/SKILL.md");

  it("/snpa-watch は、work/ を開く、検索する、cd することを、理由を添えて禁じる", () => {
    const rules = text().split(/^## /m).find((s) => s.startsWith("守ること"));
    assert.ok(rules, "「守ること」の節がありません");
    assertLine(rules, /`work\/`/, /開かない/, /検索しない/, /`cd` しない/, /CLAUDE\.md/);
  });

  it("/snpa-watch に、work/ を読むことを許す文が無い", () => {
    const lines = text().split("\n").filter((l) => l.includes("work/"));
    for (const line of lines) assert.doesNotMatch(line, /読んでよい|読んでもよい|必要なところだけ|必要なら/);
  });
});
