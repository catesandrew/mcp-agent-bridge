---
"mcp-agent-bridge": minor
---

`review` and `ask` on the Claude, Codex and Copilot bridges are confined: read-only inside `cwd` (or an empty directory without one), with no clone or user configuration, writes or network. `cwd` must be strictly inside an allowed root. Codex gains an `ask` tool and `review` accepts `cwd`. Runner and proxy timeouts are 900s. The user's Codex review instructions no longer apply to `review`.
