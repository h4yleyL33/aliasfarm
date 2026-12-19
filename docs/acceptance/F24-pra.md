# Pra-F24 — bukti pemeriksaan global (2026-12-20)

Semua temuan di bawah dibiarkan; tidak ada berkas instruksi global yang diubah.

## 1. 5 berkas instruksi global yang termuat

Sumber: `~/.config/opencode/opencode.json` → `instructions` (4 item) + `~/.claude/CLAUDE.md`
yang otomatis termuat (5 blok "Instructions from" di system prompt sesi).

| # | Path | Rujukan skill mati? |
|---|---|---|
| 1 | `~/.claude/CLAUDE.md` | YA — skill `mineru` (`~/.agents/skills/mineru`, kini `.disabled`) dan `graphify` (`~/.claude/skills/graphify/SKILL.md`, kini `.disabled`) |
| 2 | `~/.gemini/config/plugins/graphify/rules/AGENTS.md` | TIDAK — hanya CLI/MCP `graphify` dan `graphify-out/` (bukan skill/SKILL.md) |
| 3 | `~/.gemini/config/plugins/firebase/rules/remote-env-auth.md` | TIDAK — hanya `npx skills add/update` generik |
| 4 | `~/.gemini/config/plugins/tavily/rules/tavily-awareness.md` | TIDAK — hanya MCP `tavily_search`/`tavily_extract` |
| 5 | `~/.gemini/config/plugins/antigravity-flow/rules/AGENTS.md` | TIDAK — hanya subagent `browser` |

Catatan: `~/AGENTS.md` ada dan merujuk skill `mineru`, tetapi bukan salah satu dari 5 blok
yang termuat sesi ini (tidak ada di `instructions`); `~/CLAUDE.md` kosong (0 byte).

## 2. Rename `%USERPROFILE%\.agents\skills` (2026-12-20)

```text
SEBELUM: skills=True disabled=False
SESUDAH: skills=False disabled=True
isi .agents/skills.disabled: anatomy [dir], caveman [dir], mineru [dir], sculta [dir]
```

Pemulihan: `Rename-Item "$env:USERPROFILE\.agents\skills.disabled" "skills"`.
