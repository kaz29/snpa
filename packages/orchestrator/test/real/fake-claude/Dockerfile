# 実 CLI の e2e 用のスタックのイメージ。派生イメージを作る処理（packages/sandbox/src/image.ts）が、
# 公式のインストーラーの代わりに偽の claude を置く（docs/contract-test.md）
FROM node:22.24.0-alpine
COPY claude.mjs /opt/fake-claude/claude.mjs
COPY curl bash /usr/local/bin/
RUN chmod 755 /opt/fake-claude/claude.mjs /usr/local/bin/curl /usr/local/bin/bash
