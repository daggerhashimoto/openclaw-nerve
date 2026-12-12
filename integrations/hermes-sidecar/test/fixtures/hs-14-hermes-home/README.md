# A sample Hermes home for the skills tests (HS-14)

`skills/` holds five of Hermes' bundled skills, captured from Hermes v1.0.0 at commit 2e0157dd on
2026-12-09: each `SKILL.md` is the front matter and opening lines of the file of the same path under
Hermes' `skills/` directory, unchanged; the rest of each file is left out. `skills/.bundled_manifest`
holds those five skills' lines of the manifest Hermes wrote when it seeded its skills directory
(tools/skills_sync.py:116-133).

Hermes Agent is MIT licensed, Copyright (c) 2025 Nous Research. The skills say so in their own
front matter.

Tests copy this directory into a temporary one before they change anything in it.
