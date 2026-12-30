#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
target_root="${DSH_HOME:-$HOME/.dsh}/skills"
skills=(jlink-flash rtt-debug-session esp32-tools)

if [[ ! -d "$repo_root/skills" ]]; then
  printf 'Skill source directory not found: %s\n' "$repo_root/skills" >&2
  exit 1
fi
mkdir -p -- "$target_root"

for skill in "${skills[@]}"; do
  source_file="$repo_root/skills/$skill/SKILL.md"
  target_dir="$target_root/$skill"
  target_file="$target_dir/SKILL.md"
  if [[ ! -f "$source_file" ]]; then
    printf 'Missing source: %s\n' "$source_file" >&2
    exit 1
  fi
  if [[ -e "$target_file" ]]; then
    if cmp -s -- "$source_file" "$target_file"; then
      printf 'Already current: %s\n' "$target_file"
      continue
    fi
    printf 'Existing skill differs; inspect it before replacement: %s\n' "$target_file"
    if [[ ! -t 0 ]]; then
      printf 'Non-interactive run will not overwrite existing files.\n' >&2
      exit 2
    fi
    read -r -p "Replace this skill file? [y/N] " answer
    if [[ "$answer" != y && "$answer" != Y ]]; then
      printf 'Kept existing skill: %s\n' "$target_file"
      continue
    fi
    tmp_file="$(mktemp "$target_dir/.SKILL.md.XXXXXX")"
    cp -- "$source_file" "$tmp_file"
    mv -f -- "$tmp_file" "$target_file"
    printf 'Updated: %s\n' "$target_file"
  else
    mkdir -p -- "$target_dir"
    cp -- "$source_file" "$target_file"
    printf 'Installed: %s\n' "$target_file"
  fi
done
