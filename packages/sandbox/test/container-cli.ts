/** テスト用: Claude CLI を足さない元のイメージのまま、本物のコンテナのフローで CLI を動かす */
import { main } from "../src/cli.js";
import { containerFlow } from "../src/container-flow.js";
import { ensureImage } from "../src/image.js";

const argv = process.argv.slice(2);
const stacksDir = argv[argv.indexOf("--stacks-dir") + 1]!;
const code = await main(argv, {
  flow: containerFlow({ stacksDir, onLine: () => {}, prepareImage: async (r) => (await ensureImage(r.base, r), r.base) }),
});
process.exit(code);
