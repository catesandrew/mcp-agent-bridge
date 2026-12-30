# Confinement

`review` and `ask` treat what they are given as untrusted. Pass `cwd` to let the model read a clone; without it they run in an empty throwaway directory.

`cwd` must be an absolute path that resolves to a directory strictly inside an allowed root (`CLAUDE_ALLOWED_CWD_ROOTS`, `CODEX_ALLOWED_CWD_ROOTS`, `COPILOT_ALLOWED_CWD_ROOTS`). A root itself is refused.

| Bridge | How | Still readable outside `cwd` |
| --- | --- | --- |
| Claude | `--restricted --safe-mode`, `Read`, `Grep` and `Glob` only | nothing |
| Codex | starts in an empty directory with an empty `HOME` and `CODEX_HOME`, permissions profile without writes or network | operating system paths such as `/etc`, and the login shell's install directories. The existence and size of other files are visible. It can also query launchd: `launchctl print` shows the arguments and environment variables of your services, so keep secrets out of them |
| Copilot | throwaway `COPILOT_HOME`, `view` only | nothing |

None of them loads hooks, settings, instruction files or MCP servers from the clone or from your own setup. Organization-managed Claude settings still apply.

A Codex call that times out can leave a command the model started still running, inside the sandbox.

## Choosing a model

`review` takes an optional `model` that overrides `CLAUDE_REVIEW_MODEL`, `CODEX_REVIEW_MODEL` or `COPILOT_REVIEW_MODEL` for that call. It must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`. If the call fails, the error names the model.

## Review log

Each `review` and `ask` call writes one `review-log {json}` line to stderr. It holds no file contents, prompts, responses, commands, error messages or tokens.

| Field | Claude | Codex | Copilot |
| --- | --- | --- | --- |
| `models` (that answered) | yes | not exposed | yes |
| `requestedModel` | yes | yes | yes |
| `files` read | yes (`Read`) | not exposed | yes (`view`) |
| `filesNamedInCommands` | - | clone files named in shell commands | - |
| `tokens` | input, cached, output | input, cached, output | output only |
| `premiumRequests` | not exposed | not exposed | yes |

`tool`, `provider`, `time`, `durationMs` and `outcome` (`ok`, `error`, `timeout`) are always present. After a timeout the CLI may have reported little or nothing, so fields stay `null`. A `null` `requestedModel` means the CLI's default.

## Not confined

`code_review`, `codex`, `codex_reply`, `implement`, `analyze_failure`, `quick_analysis`, `agent_chat`, `open_pr_*` and `review_pr_*` run with your normal CLI configuration.

## Requirements

- Claude Code with `--restricted` (tested with 2.1.358).
- Codex with permissions profiles (tested with 0.164.0). Login is read from `auth.json` in `CODEX_HOME`.
- Copilot login that works with an empty `COPILOT_HOME`: the system keychain, `GH_TOKEN` or `COPILOT_GITHUB_TOKEN`.

Tested on macOS only.

## Testing

```bash
bun run build
RUN_LIVE_CONFINEMENT=1 npx vitest run src/shared/__tests__/confinement.live.test.ts
```

This calls the real CLIs against a hostile fixture and uses model credits. Set the variable to `claude`, `codex` or `copilot` to run one.
