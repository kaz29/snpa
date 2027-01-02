<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/snpa-logo-dark.svg">
  <img alt="snpa" src="docs/assets/snpa-logo-light.svg" width="280">
</picture>

# snpa

[![npm](https://img.shields.io/npm/v/%40snpa%2Fcli)](https://www.npmjs.com/package/@snpa/cli)

[日本語](README.md) | English | [Release notes](https://github.com/kaz29/snpa/releases)

**snpa** takes a spec file or a GitHub issue, has Claude implement it inside a Docker sandbox, and hands the result to you as a draft PR for review.

The name: *sunaba* (Japanese for sandbox) + *party* / **S**andboxes **N**eed **P**eople, **A**lways

> [!NOTE]
> The CLI output and the documents linked from this page are in Japanese only.

## What it does
- **Implement a single spec** (`snpa run`): give it a Markdown spec, and it repeats test → implement → review, then opens a draft PR
- **Work from GitHub Issues** (`snpa start`): runs continuously and works on issues labeled `ai:ready` in parallel

```mermaid
flowchart LR
  I["Spec / issue"] --> A["Analyze the spec"]
  subgraph S["Docker sandbox"]
    A --> T["Write tests"] --> C["Implement"] --> R["Review"]
    R -- "Changes needed" --> T
  end
  R -- Approved --> P["Draft PR"] --> H["Human review"]
  S -. "Unclear point" .-> Q["Stop and ask"] -. "You answer" .-> S
```

When something in the spec is unclear, snpa stops and asks instead of guessing. Once you answer, it picks up where it left off.

## Safety
- The container that runs Claude and your tests never receives your real Claude or GitHub credentials. The only exceptions are read-only credentials you explicitly configure for private npm registries ([details](docs/registries.md)) or Composer sources ([details](docs/decisions/D105-composer-auth.md)). The AI in the container can read those, so use dedicated, read-only tokens
- That container can only reach a relay to the Claude API and the hosts allowed by the stack (the definition of the runtime environment for a language)
- Commits, pushes, and PR creation happen outside the container. snpa never merges
- If the AI changes the target repository's CI definitions (`workflows` and `actions` under `.github`), the changes are reverted

This does not prevent everything. For example, code could still be sent out through an allowed host ([remaining risks](docs/egress.md#残るリスク)).

## Requirements
- macOS or Linux
- Node.js 22 or later, git, and Docker 28 or later
- A Claude subscription or an API key
- A GitHub account that can push to the target repository

## Try it
Install snpa and set your credentials.

```bash
npm install -g @snpa/cli

# Create it with `claude setup-token`. For an API key, set ANTHROPIC_API_KEY instead
export CLAUDE_CODE_OAUTH_TOKEN=...
# If you don't use gh, set a token directly
export GITHUB_TOKEN=$(gh auth token)
```

Inside a clone of the target repository, check the prerequisites and then pass in a spec.

```bash
snpa doctor --stack node-pnpm
snpa run --spec docs/spec/paging.md --stack node-pnpm
```

- The bundled stacks are `node-pnpm`, `node-npm`, and `php-composer`. Run `snpa stacks show node-pnpm` to see which test and lint commands a stack uses. You can also define your own
- Work happens in a separate clone, so your local files are not changed. It starts from the default branch of `origin`, so commits you haven't pushed are not included
- The spec is committed to the working branch and pushed to GitHub
- Runs use your Claude subscription limits or incur API charges

## Learn more
- [Usage](packages/cli/README.md): configuration for GitHub Issues, required token permissions, and answering questions
- [Stack definitions](docs/cli-spec.md#スタック定義-置き場namestackyaml): how to fit snpa to your own project
- [Design documents](docs/README.md): how it works and why it was built this way

## Contributing
See [AGENTS.md](AGENTS.md) for the rules and how to run the tests, and the [open issues](https://github.com/kaz29/snpa/issues) for remaining work.

```bash
pnpm install
pnpm typecheck
pnpm test
node packages/cli/bin/snpa.mjs --help   # Run without building
```

## License
[MIT](LICENSE)
