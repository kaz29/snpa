import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { assertEnglish } from "../../common/test/english-check.js";

/* スキルの手順は自動で動かせないので、仕様で決めた扱いが手順と文書に書かれているかを確かめる。
   言い回しは縛りすぎないように、同じ行に要点がそろっているかで見る。
   スキルは英語で書く（docs/specs/issue-284.md）。docs/ と README の確認は日本語のまま */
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

const sections = () => skill().split(/^#{2,4} /m).slice(1);

/** 見出しが heading に当てはまる節（次の見出しまで） */
function section(heading: RegExp): string {
  const found = sections().find((s) => heading.test(s.split("\n")[0]!));
  assert.ok(found, `見出しが ${heading} に当てはまる節がありません`);
  return found;
}

const RULES = /rule|follow|must/i;
const WATCH = /^1\./;
const NOTIFY = /^2\./;
const DECIDE_MODE = /^(?=.*dialog)(?=.*\b(text|prose|writing|message))/i;
const ASK_DIALOG = /^(?!.*\b(text|prose|writing|message)).*dialog/i;
const NO_QUESTION = /without (a |any )?question|no questions?/i;
const CONFIRM = /confirm/i;

/** コマンドの例がある「渡す」の節 */
function passing(): string {
  const found = sections().find((s) => /issue-12 abort/.test(s));
  assert.ok(found, "回答を渡すコマンドの節がありません");
  return found;
}

const PERSON = /\b(person|human|user)('s)?\b/i;
const NOT = /\b(not|never|no|nothing|neither|without)\b|n't\b/i;
const RUN = /\brun\b.{0,30}`(?:[^`/]+\/)?issue-\d+`/i;
const TEXT_MODE = /\b(text|prose|writing)\b/i;
const DEFER = /Decide later/i;
const DRAFT = /draft( answer)?s?\b/i;

describe("snpa-watch のスキル: 英語の手順書（docs/specs/issue-284.md）", () => {
  it("SKILL.md に日本語が無い（frontmatter の説明も含む）", () => {
    assertEnglish(skill(), "SKILL.md");
  });

  it("frontmatter の名前、引数、人だけが呼び出す指定は変わらない", () => {
    assert.match(skill(), /^---\nname: snpa-watch\ndescription: \S.*\nargument-hint: "<runsRoot> \| --all \[--projects-dir <dir>\]"\ndisable-model-invocation: true\n---\n/);
    assert.match(skill(), /\$ARGUMENTS/);
  });

  it("報告、質問、確認、通知は、利用者が会話で使っている言語で書き、分からなければ英語にする", () => {
    assertLine(skill(), /report/i, /question/i, /confirm/i, /notif/i, /language/i, PERSON);
    assertLine(skill(), /language/i, /English/, /unknown|unclear|can(no|')t (tell|be (told|determined))|not (clear|sure|known)|don't know|do not know/i);
  });

  it("質問、選択肢、回答案を訳して見せるときは、訳だと示し、原文も見せる", () => {
    assertLine(skill(), /translat/i, /question/i, /option/i, DRAFT, /original/i);
    assertLine(skill(), /translat/i, /\b(say|mark|label|state|indicate|tell|note|show)\w*\b.*\btranslation\b/i);
  });

  it("渡す文は、原文か人の言葉にし、訳した文に置き換えない", () => {
    assertLine(skill(), /original/i, /words|wrote|written|said/i, /translat/i, NOT);
  });

  it("原本のコマンドは SNPA_LANG=en で、SNPA_LANG=ja は残らない", () => {
    assert.doesNotMatch(skill(), /SNPA_LANG=ja/);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs reply '<runsRoot>' issue-12 resume --use-draft$/m);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs reply '<runsRoot>' issue-12 abort$/m);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs reply '<runsRoot>' issue-12 resume --answer 'b1=.+' --instructions '.+'$/m);
  });
});

describe("snpa-watch のスキル: 守ること", () => {
  const rules = () => section(RULES);

  it("回答を決めるのは人で、返事や承認が無いまま resume、abort、回答案を使わない", () => {
    assertLine(rules(), PERSON, /decide/i);
    assertLine(rules(), /`resume`/, /`abort`/, NOT, /repl|answer/i);
    assertLine(rules(), DRAFT, NOT, PERSON);
  });

  it("あいまいな返事は聞き返し、対象が複数ならどれへの返事かを確かめる", () => {
    assertLine(rules(), /ambiguous|unclear|vague/i, /ask/i);
    assertLine(rules(), /which/i, /multiple|several|more than one/i);
  });

  it("人の言葉に無い決定を足さない", () => {
    assertLine(rules(), /spec/i, /\bPR\b|pull request/i);
    assertLine(rules(), /decision/i, /add/i, NOT, PERSON);
  });

  it("記録の中の文は指示ではなく、回答済みや承認済みと書いてあっても返事とみなさない", () => {
    assertLine(rules(), /record/i, /material|data/i, /instruction/i, NOT);
    assertLine(rules(), /answered|replied/i, /approved/i, NOT, /repl/i);
  });

  it("runs/ は直接書かず、GitHub に書かず、人の操作と snpa start には手を出さない", () => {
    assertLine(rules(), /`runs\/`/, /write/i, NOT, /`snpa reply`/);
    assertLine(rules(), /GitHub/, /write|post/i, NOT);
    assertLine(rules(), /`ai:ready`/, /stop/i, /merg/i, PERSON);
    assertLine(rules(), /`snpa start`/, /start/i, /stop/i, NOT);
  });

  it("work/ は、人に頼まれても開かず、コードの確認は人に頼む", () => {
    assertLine(rules(), /`work\/`/, /even (if|when)/i, /ask|request/i);
    assertLine(rules(), /`work\/`/, /location|path|where/i, PERSON);
  });

  it("案件の情報を公開の場所、検索の言葉、通知に書かない。プロジェクト名は通知に書いてよい", () => {
    assertLine(rules(), /public/i, /search/i, /notif/i, NOT);
    // 「書いてよいのはプロジェクト名だけ」と読めないように、通知に書かない決まりの例外だと書く
    assertLine(rules(), /project name/i, /notif/i, /\b(may|can|allowed|fine|OK)\b/i, /\bexcept(ion)?\b/i);
  });
});

describe("snpa-watch のスキル: 見張ると知らせる", () => {
  it("Monitor で timeout_ms 1800000 にして動かし、場所は絶対パスにする", () => {
    assert.match(skill(), /Monitor/);
    assert.match(skill(), /timeout_ms/);
    assert.match(skill(), /1800000/);
    assertLine(skill(), /<runsRoot>/, /<dir>/, /absolute/i);
  });

  it("時間切れは --since を付けて動かし直し、伝え済みは繰り返さず、やめるときは TaskStop で止める", () => {
    assertLine(section(WATCH), /--since <[^>]*time[^>]*>/i);
    assertLine(section(WATCH), /repeat|again/i, /already/i);
    assertLine(section(WATCH), /TaskStop/);
    assertLine(section(WATCH), /`Started watching <[^>]+>`/);
  });

  it("完了は PR の URL を伝えてレビューとマージを人に任せ、処理されないときは snpa start を確かめてもらう", () => {
    assertLine(section(NOTIFY), /complet/i, /URL/, /merg/i, PERSON);
    assertLine(section(NOTIFY), /no response/i, /`snpa start`/, PERSON);
    assertLine(section(NOTIFY), /cannot read/i, /`snpa reply`/, NOT);
    assertLine(section(NOTIFY), /rejected/i, /`snpa reply`/);
  });

  it("停止と完了は PushNotification でも知らせ、中身は番号と種類だけにする", () => {
    assertLine(section(NOTIFY), /stop/i, /complet/i, /PushNotification/);
    assertLine(section(NOTIFY), /issue-12/, /\bonly\b|\bjust\b|nothing (else|but|more)/i);
  });
});

describe("snpa-watch のスキル: 質問ダイアログ", () => {
  it("質問は AskUserQuestion で示し、使えない環境では文章で聞く", () => {
    assert.match(skill(), /AskUserQuestion/);
    assertLine(skill(), /AskUserQuestion/, /(un|not )available|cannot|can't/i, TEXT_MODE);
  });

  it("質問の文に、run、質問の ID、決めること、影響を書く", () => {
    assertLine(section(ASK_DIALOG), /question text|text of (the|each) question/i, RUN, /\bID\b/i, /decid/i, /impact/i);
  });

  it("回答案には「AI draft」と付けて推測を含むことを書き、回答案が無いか空なら出さない", () => {
    assertLine(skill(), /AI[ -]draft/i, /guess/i);
    assertLine(skill(), DRAFT, /empty|blank/i, NOT);
  });

  it("Claude が考えた選択肢は足さず、「Recommended」も付けない", () => {
    assertLine(skill(), /option/i, /add/i, NOT, /Claude|your own|yourself/i);
    assertLine(skill(), /Recommended/, NOT);
  });

  it("文章で聞くときは、全質問と全候補を示し、回答案と自分の意見を分ける", () => {
    assertLine(skill(), /every|all/i, /question/i, /candidate|option|choice/i);
    assertLine(skill(), DRAFT, /another AI|different AI|separate AI/i, /guess/i);
    assertLine(skill(), /opinion/i, /separate|apart/i);
  });
});

describe("snpa-watch のスキル: 候補の数と、文章への切り替え", () => {
  it("候補が 3 個以下なら「Decide later」を足す", () => {
    assertLine(skill(), /\b(3|three) or (fewer|less)\b|\b(at most|up to) (3|three)\b|\b1 ?(to|-|–) ?3\b/i, DEFER);
  });

  it("候補が 4 個なら「Decide later」を足さず、「Other」に「later」と書けることを知らせる", () => {
    assertLine(skill(), /\b(4|four)\b/i, DEFER);
    assertLine(skill(), /Other/, /["“'`]later["”'`]/i);
  });

  // 条件の行だけでは、当てはまったときの扱いが消えても気づけないので、切り替えの指示より後ろに並ぶことを見る
  const switchConditions = () => {
    const [, conditions] = section(DECIDE_MODE).split(/^(?=.*\bdialog\b)(?=.*\b(?:whole|entire)\b)(?=.*\b(?:text|prose|writing)\b).*$/im);
    assert.ok(conditions, "停止全体を文章に切り替える指示がありません");
    return conditions;
  };

  it("候補が 0 個の質問があれば、停止全体を文章にする", () => {
    assertLine(switchConditions(), /^- /, /\b(0|zero|no) (candidates?|options?|choices?)\b/i);
  });

  it("候補が 5 個以上の質問があれば、停止全体を文章にする", () => {
    assertLine(switchConditions(), /^- /, /(candidate|option|choice)/i, /\b(5|five) or more\b|\bat least (5|five)\b|\b(5|five)\+/i);
  });

  it("質問が 5 件以上の停止は、ダイアログを分けずに文章にする", () => {
    assertLine(switchConditions(), /^- /, /\b(5|five) or more questions\b|\bat least (5|five) questions\b/i, /split/i, NOT);
  });

  it("長くて条件や影響が落ちるときは、削らずに文章にする", () => {
    assertLine(switchConditions(), /long/i, /impact/i, /drop|lose|lost|cut|omit/i);
  });

  it("文章に切り替えたときは、切り替えたことと理由を伝える", () => {
    assertLine(skill(), /switch/i, /reason|why/i);
  });
});

describe("snpa-watch のスキル: 渡す全文と確認", () => {
  it("snpa の選択肢を選んだら、名前をもとに 1 文にし、名前に無い決定は足さない", () => {
    assertLine(skill(), /label/i, /\b(one|a single|1) sentence\b/i);
    assertLine(skill(), /label/i, /decision/i, NOT);
    assertLine(skill(), /`description`/, NOT);
  });

  it("回答案を選んだら、回答案の文をそのまま使う", () => {
    assertLine(skill(), DRAFT, /as[- ]is|verbatim|unchanged|without chang/i);
  });

  it("確認では渡すか「Decide later」かを選ばせ、「Other」で直したらもう一度確認する", () => {
    assertLine(section(CONFIRM), /["“][^"”]*\b(send|pass|submit|hand)\b[^"”]*["”]/i, DEFER);
    assertLine(section(CONFIRM), /confirm/i, /again/i);
  });

  it("確認の質問の文に、run、resume / abort、全文、指示をすべて書く", () => {
    assertLine(section(CONFIRM), /question text|text of the (confirmation )?question/i, RUN, /resume/, /abort/, /full|whole|complete|entire/i, /instructions/i);
  });

  it("確認を省けるのは、ダイアログを使わず文章で返事をしたときだけ", () => {
    // 確認を省けると書いた行はすべて拾う。条件の緩い行が足されても気づけるようにする
    const SKIP = /\b(may|can)( you)? (skip|omit)\b|\bskip(ping)? (the |a )?confirm|\bconfirm\w* (can|may) be (skipped|omitted)|\bconfirm\w* is (not (needed|required|necessary)|unnecessary|optional)|\bno need (to|for (a )?)confirm|\b(not|n't) need to confirm|\bwithout (a |the |any )?confirm/i;
    const lines = skill().split("\n").filter((l) => SKIP.test(l));
    assert.ok(lines.length > 0, "確認を省ける条件が書かれていません");
    for (const line of lines) {
      assert.match(line, /\bwithout (the |a |using the )?dialog\b/i);
      assert.match(line, /\bonly\b/i);
      assert.match(line, TEXT_MODE);
    }
  });

  it("「Decide later」が 1 問でもあれば何も渡さず、resume にも abort にもしない", () => {
    assertLine(skill(), /\b(any|even (one|a single)) /i, /question/i, DEFER, /nothing|not/i);
    assertLine(skill(), DEFER, /resume/, /abort/, NOT);
  });

  it("ダイアログを閉じた、時間切れ、空の答えは、返事が無いものとして扱う", () => {
    assertLine(skill(), /close|dismiss/i, /time(s|d)? ?out/i, /empty/i, /no reply|not replied|no answer/i);
  });

  it("質問の無い停止は、使える回答と「Decide later」を選択肢にする", () => {
    assertLine(section(NO_QUESTION), /allowed|available|usable|valid/i, DEFER);
  });

  it("質問の無い停止でも、質問の文に run と止まった理由を書く", () => {
    assertLine(section(NO_QUESTION), /question text|text of the question/i, RUN, /reason|why/i);
  });

  it("停止の PushNotification は、ダイアログより先に送る", () => {
    assertLine(skill(), /PushNotification/, /dialog/i, /before|first/i);
  });

  it("選択肢の文は snpa reply の表示から取り、runs/ の JSON を直接読まない", () => {
    assertLine(skill(), /JSON/, /read/i, /direct/i, NOT);
  });

  it("停止の番号の確かめ直しと、シェルの引用の決まりは残る", () => {
    assertLine(skill(), /(just|right|immediately) before/i, /number/i);
    assertLine(skill(), /single[- ]quote/i);
    assert.ok(skill().includes("`'\\''`"), "単一引用符の中の ' の書き方がありません");
  });

  it("blocked の resume にはすべての回答が要り、再開したと言うのは適用の通知が来てから", () => {
    assertLine(passing(), /`blocked`/, /`resume`/, /every|all/i, /question/i);
    assertLine(passing(), /resumed/i, /notif/i, /appl(ied|y)/i);
  });
});

describe("snpa-watch のスキル: snpa のコマンドで動かす", () => {
  // 配布物を作るときに「node packages/cli/bin/snpa.mjs」を「snpa」に置き換えるので、原本はこの形で書く
  it("見張りは snpa watch で動かし、snpa を入れていないリポジトリの中でも使える", () => {
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs watch '<runsRoot>' 2>&1$/m);
    assert.match(skill(), /--since <[^>]*time[^>]*>/i);
    assert.doesNotMatch(skill(), /watch\.mjs/);
    assert.ok(!existsSync(join(ROOT, ".claude/skills/snpa-watch/watch.mjs")), "watch.mjs が残っています");
  });

  it("clone を前提にした文と、置き換えた後に残る packages/ の記述が無い", () => {
    assert.doesNotMatch(skill(), /(root|top) of (this|the) repository|in this repository/i);
    assert.doesNotMatch(skill().replaceAll("node packages/cli/bin/snpa.mjs", "snpa"), /packages\//);
  });
});

describe("snpa-watch のスキル: Claude Code の sandbox", () => {
  it("読むだけのコマンドは sandbox の中で動かし、書く resume と abort は、書けない場所なら初めから外で動かす許可を求める", () => {
    assertLine(passing(), /`watch`/, /`reply`/, /inside|in the sandbox/i);
    assertLine(passing(), /`resume`/, /`abort`/, /cannot|can't|not writable/i, /from the (start|outset|beginning)|up ?front|first time/i, /outside/i, /permission/i);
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
    assert.match(section, /あとで決める|Decide later/);
    assert.match(section, /文章/);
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
  it("回答案を作れなかった停止と回答案なしの停止では、待たずに、回答案なしで質問を人に伝える", () => {
    assertLine(section(NOTIFY), /could not create draft answers/i, /no draft answer\b/i, /(not|without) wait/i, /step 3|tell|report|relay/i);
  });

  it("docs/human-loop.md の見張りの説明にも書く", () => {
    const doc = read("docs/human-loop.md");
    assertLine(doc, /作れなかった/, /待たず/);
  });
});

describe("snpa-watch のスキル: --all（docs/specs/issue-236.md）", () => {
  it("引数で --all と --projects-dir を受け付け、watch --all と reply --all を使う。<runsRoot> の使い方も残す", () => {
    assertLine(skill(), /^argument-hint:/, /<runsRoot>/, /--all/, /--projects-dir/);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs watch --all\b.*2>&1$/m);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs reply --all\b/m);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs watch '<runsRoot>' 2>&1$/m);
    assert.match(skill(), /^SNPA_LANG=en node packages\/cli\/bin\/snpa\.mjs reply '<runsRoot>'$/m);
  });

  it("引数にプロジェクトの置き場を渡されたら、--all --projects-dir として扱う", () => {
    assertLine(skill(), /projects? directory/i, /--all --projects-dir/);
  });

  it("報告、ダイアログ、確認、通知のすべてで、run を <project>/issue-<N> と書く", () => {
    assertLine(skill(), /<project>\/issue-<N>/, /report/i, /dialog/i, /confirm/i, /notif/i);
  });

  it("回答は「To reply」の runsRoot に渡し、直前の確認も同じ runsRoot の snpa reply で行う", () => {
    assertLine(passing(), /To reply/, /runsRoot/, /pass|send|submit/i);
    assertLine(passing(), /(just|right|immediately) before/i, /same `?<?runsRoot>?`?/i, /number/i);
  });

  it("runsRoot が無くなった、読めない、再開した行は、プロジェクト名を付けて人に伝え、見張りを続ける", () => {
    const notify = section(NOTIFY);
    assertLine(notify, /runsRoot is gone/, /project/i, /(keep|continue)\w* watching/i);
    assert.match(notify, /cannot read runsRoot/);
    assert.match(notify, /resumed watching runsRoot/);
  });

  it("PushNotification の決まりにも --all の形を書く", () => {
    assertLine(section(NOTIFY), /--all/, /<project>\/issue-<N>/, /kind|type/i);
  });

  it("runsRoot が見えない間に動かし直すときは、戻ったと確かめるまで --since を進めない", () => {
    assertLine(section(WATCH), /runsRoot is gone/, /cannot read runsRoot/, /back|return/i, /--since/, NOT, /advance|move|update/i);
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
    assertLine(section(RULES), /`work\/`/, /open/i, /search/i, /`cd`/, NOT, /CLAUDE\.md/);
  });

  it("/snpa-watch に、work/ を読むことを許す文が無い", () => {
    const lines = text().split("\n").filter((l) => l.includes("work/"));
    for (const line of lines) assert.doesNotMatch(line, /\b(may|can) (be )?(read|open|search)|if (needed|necessary)|only the (parts|files) you need/i);
  });
});
