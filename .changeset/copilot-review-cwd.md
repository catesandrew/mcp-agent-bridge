---
"mcp-agent-bridge": patch
---

The Copilot bridge's `review` tool accepts `cwd` and reads that directory read-only. Allowed roots come from `COPILOT_ALLOWED_CWD_ROOTS`, falling back to `CLAUDE_ALLOWED_CWD_ROOTS`.
