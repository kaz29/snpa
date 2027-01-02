import { createHash } from "node:crypto";
import { t } from "@snpa/common";
import { docker, dockerOk } from "./docker.js";
import { RunFailure } from "./flow.js";

/** 派生イメージに入れる Claude CLI の版。上げると、次の run でイメージを作り直す。 */
export const CLAUDE_VERSION = "2.1.358";

/** 公式のインストーラーで入れ、どの UID からも使える場所に実体を置く。UID の名前が無いと動かないツールのため、passwd にも足す。
 * setup で入れたコマンドを使えるよう、HOME の中の .local/bin に PATH を通す。HOME は AI が書けるので、
 * 末尾に足す。先頭だと、そこに置いた偽物が sh や node、mktemp の代わりに動く。 */
const DOCKERFILE = `ARG BASE=scratch
FROM \${BASE}
ARG CLAUDE_VERSION
ARG AGENT_UID
ARG AGENT_GID
ENV PATH=\${PATH}:/home/agent/.local/bin
USER root
RUN set -eu; \\
  export HOME=/tmp/claude-install; mkdir -p "$HOME"; \\
  curl -fsSL https://claude.ai/install.sh -o "$HOME/install.sh"; \\
  bash "$HOME/install.sh" "$CLAUDE_VERSION"; \\
  cp -L "$HOME/.local/bin/claude" /usr/local/bin/claude; \\
  chmod 755 /usr/local/bin/claude; \\
  rm -rf "$HOME"; \\
  if ! cut -d: -f3 /etc/passwd | grep -qx "$AGENT_UID"; then \\
    echo "agent:x:$AGENT_UID:$AGENT_GID::/home/agent:/bin/sh" >> /etc/passwd; \\
  fi
`;

/** イメージの取得と作成、それぞれの上限。止まったままだと、heartbeat は進むので、無応答としても検知されない */
const IMAGE_TIMEOUT_MS = 30 * 60_000;

export interface ImageRequest {
  /** スタックの image */
  base: string;
  stack: string;
  uid: number;
  gid: number;
  signal: AbortSignal;
  onLine: (line: string) => void;
  /** 取得と作成、それぞれの上限。省略時は 30 分 */
  timeoutMs?: number;
}
/** コンテナに使うイメージを用意し、その名前を返す */
export type PrepareImage = (req: ImageRequest) => Promise<string>;

const imageId = async (ref: string, signal: AbortSignal) => {
  const r = await docker(["image", "inspect", "--format", "{{.Id}}", ref], { signal });
  return r.code === 0 ? r.stdout : null;
};

/** イメージが手元に無ければ取得し、その ID を返す。あれば更新は確かめない。 */
export async function ensureImage(ref: string, { signal, onLine, timeoutMs = IMAGE_TIMEOUT_MS }: Pick<ImageRequest, "signal" | "onLine" | "timeoutMs">): Promise<string> {
  const id = await imageId(ref, signal);
  if (id) return id;
  await dockerOk(t(`イメージの取得（${ref}）`, `Pulling the image (${ref})`), ["pull", ref], { signal, onLine, timeoutMs });
  const pulled = await imageId(ref, signal);
  if (!pulled) throw new RunFailure("DOCKER_FAILED", t(`取得したイメージが見つかりません: ${ref}`, `The pulled image is not found: ${ref}`), true);
  return pulled;
}

/** スタックのイメージに Claude CLI を足した派生イメージを用意する。中身を決めるものが同じなら使い回す。 */
export const prepareClaudeImage: PrepareImage = async (req) => {
  const baseId = await ensureImage(req.base, req);
  const hash = createHash("sha256").update(JSON.stringify([baseId, CLAUDE_VERSION, req.uid, req.gid, DOCKERFILE])).digest("hex");
  const tag = `snpa/${req.stack.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}:${hash.slice(0, 16)}`;
  if (await imageId(tag, req.signal)) return tag;

  const buildArgs = { BASE: req.base, CLAUDE_VERSION, AGENT_UID: req.uid, AGENT_GID: req.gid };
  await dockerOk(
    t("派生イメージの作成（元のイメージに bash と curl が必要）", "Building the derived image (the base image needs bash and curl)"),
    ["build", "--progress", "plain", "--label", "snpa.kind=image", "-t", tag, ...Object.entries(buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]), "-"],
    { signal: req.signal, onLine: req.onLine, input: DOCKERFILE, timeoutMs: req.timeoutMs ?? IMAGE_TIMEOUT_MS },
  );
  return tag;
};
