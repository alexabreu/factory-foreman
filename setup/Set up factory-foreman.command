#!/bin/zsh
# Sets up factory-foreman for you in Claude Code and in Codex. Claude Code then keeps it up to
# date by itself, from the main branch; for Codex, run this again to update. It says what it will
# change and waits for a key press before changing anything. Running it again is safe: it never
# removes what's installed, and it leaves alone what isn't factory-foreman's.
source ~/.zshrc >/dev/null 2>&1
REPO=alexabreu/factory-foreman
MARK='# factory-foreman launcher, written by "Set up factory-foreman"'
here=${0:A:h} # this file's folder (inside a function, $0 is the function's name)
finish() { echo; echo "$1"; echo; read -k1 "?Press any key to close this window."; exit 0; }

command -v node >/dev/null || finish "Node isn't installed or isn't on your PATH, so nothing changed. Install Node 22.18 or later and run this again."
claude=$(command -v claude)
codex=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
[[ -x "$codex" ]] || codex=$(command -v codex)
codexhome="${CODEX_HOME:-$HOME/.codex}"
claudehome="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
if [[ -n "$PNPM_HOME" || -d "$HOME/Library/pnpm" ]]; then bindir="${PNPM_HOME:-$HOME/Library/pnpm}"; else bindir="$HOME/.local/bin"; fi

echo "factory-foreman setup"
echo
echo "This will:"
[[ -n "$claude" ]] && echo "  - Claude Code: install the factory-foreman plugin from $REPO's main branch (your user settings),"
[[ -n "$claude" ]] && echo "    and turn on auto-update for it in $claudehome/settings.json, so new versions arrive by themselves."
[[ -n "$codex" ]] && echo "  - Codex: install or update the same plugin, and copy its rule to $codexhome/rules/factory-foreman.rules,"
[[ -n "$codex" ]] && echo "    so Codex asks you before an approval, a slice merge or a test replacement."
echo "  - Make the factory-foreman command run the plugin's own copy: remove an old global install"
echo "    (pnpm) and put a small launcher in $bindir."
echo "  - Remove what the old card-approval setup added, if it's there: the relayed-approval rule in"
echo "    Claude Code's settings and the relay setting in ~/.factory-foreman/config.json."
echo
echo "Nothing else changes. Close this window to cancel."
read -k1 "?Press any key to set it up."
echo; echo

failed=()

# Adds the marketplace (an add that fails because it's there already is fine), then always refreshes
# it; a failed refresh fails the step. Never removes it, so a failed step leaves what was installed.
# A factory-foreman marketplace from elsewhere is left alone.
marketplace() { # <app> <its refresh command>
  "$1" plugin marketplace add "$REPO"
  if ! "$1" plugin marketplace list --json 2>/dev/null | grep -qF "$REPO"; then
    echo "  A factory-foreman marketplace from somewhere else may be set up; it was left alone."
    return 1
  fi
  "$1" plugin marketplace "$2" factory-foreman || { echo "  Refreshing the marketplace failed; the message above says why."; return 1; }
}

# The setup helper: it ships with the plugin; a checkout of the repo has it beside this file.
helper_path() {
  local h="$here/../packages/core/setup/settings.mjs"
  [[ -f "$h" ]] || h=$(ls -d "$claudehome"/plugins/cache/factory-foreman/factory-foreman/*/setup/settings.mjs "$codexhome"/plugins/cache/factory-foreman/factory-foreman/*/setup/settings.mjs 2>/dev/null | sort -V | tail -1)
  echo "$h"
}

# Whether Claude Code has the plugin installed: `claude plugin list` lists installed plugins only
# (its --help: "List installed plugins"). The helper reads its JSON, whatever its shape.
claude_installed() {
  local h=$(helper_path)
  [[ -f "$h" ]] && "$claude" plugin list --json 2>/dev/null | node "$h" --lists-plugin
}

if [[ -n "$claude" ]]; then
  echo "Claude Code…"
  # install fails when it's installed already; update then brings it up to date, and must work.
  if marketplace "$claude" update && { "$claude" plugin install factory-foreman@factory-foreman; "$claude" plugin update factory-foreman@factory-foreman; } && claude_installed; then
    echo "  done."
  else
    failed+=("Claude Code")
  fi
  echo
fi

if [[ -n "$codex" ]]; then
  echo "Codex…"
  if ! marketplace "$codex" upgrade; then
    failed+=("Codex")
  elif ! out=$("$codex" plugin add factory-foreman@factory-foreman 2>&1) && ! grep -qi already <<<"$out"; then
    echo "$out"
    echo "  codex plugin add factory-foreman@factory-foreman failed; its message is above."
    failed+=("Codex")
  else
    [[ -n "$out" ]] && echo "$out"
    rules=$(ls -d "$codexhome"/plugins/cache/factory-foreman/factory-foreman/*/codex/factory-foreman.rules 2>/dev/null | sort -V | tail -1)
    if [[ -f "$rules" ]] && mkdir -p "$codexhome/rules" && cp "$rules" "$codexhome/rules/factory-foreman.rules"; then
      echo "  done."
    else
      failed+=("the Codex rule (expected at $rules)")
    fi
  fi
  echo
fi

# The factory-foreman command on PATH: the plugin's own CLI, not an old global install.
# Codex runs `factory-foreman …` by name, so this is what runs after you tap Approve there.
if command -v pnpm >/dev/null && pnpm list -g --depth 0 2>/dev/null | grep -q '^factory-foreman '; then
  if pnpm remove -g factory-foreman >/dev/null 2>&1; then echo "  Removed the old global factory-foreman."
  else failed+=("removing the old global factory-foreman (pnpm remove -g factory-foreman)"); fi
fi
launcher="$bindir/factory-foreman"
if [[ ( -e "$launcher" || -L "$launcher" ) ]] && ! grep -qF "$MARK" "$launcher" 2>/dev/null; then
  echo "  Note: $launcher is there and isn't this setup's launcher, so it was left alone."
elif mkdir -p "$bindir" && cat > "$launcher" <<LAUNCHER
#!/bin/sh
$MARK: runs the newest installed copy of
# the plugin's CLI, from the app running it (Codex sets CODEX_TOOL_CALL_ID), else from either.
codex="\${CODEX_HOME:-\$HOME/.codex}"; claude="\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}"
if [ -n "\$CODEX_TOOL_CALL_ID" ]; then homes="\$codex"; else homes="\$claude \$codex"; fi
for d in \$homes; do
  c=\$(ls -d "\$d"/plugins/cache/factory-foreman/factory-foreman/*/bin/factory-foreman 2>/dev/null | sort -V | tail -1)
  [ -n "\$c" ] && [ -x "\$c" ] && exec "\$c" "\$@"
done
echo "factory-foreman isn't installed as a plugin; double-click Set up factory-foreman." >&2
exit 1
LAUNCHER
then
  chmod +x "$launcher" && echo "  factory-foreman now runs the plugin's own copy."
  [[ ":$PATH:" == *":$bindir:"* ]] || echo "  Note: $bindir isn't on your PATH; add it so Codex can run factory-foreman."
else
  echo "  Note: couldn't write $launcher, so the factory-foreman command wasn't set up."
fi

# Claude Code's auto-update, and taking back the old relayed card approvals (retired by D67).
helper=$(helper_path)
args=(--repo "$REPO" --foreman "$HOME/.factory-foreman/config.json")
[[ -n "$claude" ]] && args+=(--claude "$claudehome/settings.json")
if [[ ! -f "$helper" ]]; then
  failed+=("the settings step (the plugin's setup helper isn't installed)")
elif ! node "$helper" "${args[@]}"; then
  failed+=("the settings step")
fi

echo
(( ${#failed} )) && finish "Not everything worked: ${(j:, :)failed}. The messages above say why. Fix that and run this again."
echo "All set. Last, in the apps:"
[[ -n "$codex" ]] && echo "  - Codex: restart it, then trust factory-foreman's hooks again: Codex asks after every update. Chats opened before that"
[[ -n "$codex" ]] && echo "    don't run them, so start a new chat for factory-foreman work. To update later, run this file again."
[[ -n "$claude" ]] && echo "  - Claude Code: new sessions load the plugin. From now on it updates itself, a few minutes"
[[ -n "$claude" ]] && echo "    into a session, whenever a new version is merged to main."
finish "That's all."
