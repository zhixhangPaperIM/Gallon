# SKILL Loading

Personal Agent 只读扫描 `PERSONAL_AGENT_SKILL_ROOT`，默认是 `%USERPROFILE%\.codex\skills`。

默认 allowlist：

- `dsh-autodl-draw-codex`
- `playwright`
- `transcribe`
- `speech`
- `imagegen`
- `verification-first-delivery`
- `skill-workflow-orchestrator`

SKILL.md 的 frontmatter 中读取 `name` 和 `description`。技能正文作为上下文数据，不直接获得文件、命令、网络或浏览器权限。真正执行必须通过受控插件。
