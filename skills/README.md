# Universal DSH hardware skills

The repository stores universal instructions for `@sa100/dsh-jlink` and
`@sa100/dsh-esp32`. They contain no project-specific device IDs, serials, port
names, or artifact paths. Project-owned values belong only in that project's
untracked `AGENTS.local.md`, created by the owner from its tracked
`AGENTS.local.example.md`.

## Install or update

From a checkout of this repository, run:

```bash
bash skills/install.sh
```

The destination is `${DSH_HOME:-$HOME/.dsh}/skills/`. The script installs only
the three named skill files, never uses sudo, and leaves unrelated skills alone.
Identical files are skipped. If a target exists with different contents, the
script identifies it and asks before replacing it; in non-interactive use it
stops rather than overwriting. Re-running after a completed installation is
safe.

To update on another computer, fetch/pull the reviewed repository revision and
run the same command. Review the exact diff before confirming replacement of an
existing skill. This does not change global `AGENTS.md`, DSH profiles, or
plugins.

## Rollback

Before replacing any existing skill, make an owner-controlled backup. To roll
back an installed skill, restore that backup. If no prior skill existed, the
owner may remove only the corresponding file/directory among
`jlink-flash`, `rtt-debug-session`, and `esp32-tools`; do not remove unrelated
skills. The installer does not automatically delete or roll back files.

## Hardware gate

Every hardware skill requires an owner-verified `AGENTS.local.md` in the
working project before a hardware operation. If missing or incomplete, it
requires the agent to state the exact missing values, point to
`AGENTS.local.example.md`, ask the owner to create/fill the local file, and stop
hardware work. No skill permits auto-detection or manual utility workarounds.
