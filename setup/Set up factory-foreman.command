#!/bin/zsh
# Sets up factory-foreman for you, once, in Claude Code and in Codex. Claude Code
# then keeps it up to date by itself, from the main branch. It says what it will
# change and waits for a key press before changing anything.
source ~/.zshrc >/dev/null 2>&1
REPO=alexabreu/factory-foreman
finish() { echo; echo "$1"; echo; read -k1 "?Press any key to close this window."; exit 0; }

command -v node >/dev/null || finish "Node isn't installed or isn't on your PATH, so nothing changed. Install Node 22.18 or later and run this again."
claude=$(command -v claude)
codex=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
[[ -x "$codex" ]] || codex=$(command -v codex)
codexhome="${CODEX_HOME:-$HOME/.codex}"

echo "factory-foreman setup"
echo
echo "This will:"
[[ -n "$claude" ]] && echo "  - Claude Code: install the factory-foreman plugin from $REPO's main branch (your user settings),"
[[ -n "$claude" ]] && echo "    and turn on auto-update for it, so new versions merged there arrive without this file."
[[ -n "$codex" ]] && echo "  - Codex: install the same plugin (Codex doesn't auto-update), and add its rule to $codexhome/rules/factory-foreman.rules,"
[[ -n "$codex" ]] && echo "    so Codex asks you before an approval, a slice merge or a test replacement."
echo "  - Make the factory-foreman command run the plugin's own copy: replace the old global install"
echo "    (pnpm) with a small launcher in the same place."
echo "  - Remove what the old card-approval setup added, if it's there: the relayed-approval rule in"
echo "    ~/.claude/settings.json and the relay setting in ~/.factory-foreman/config.json."
echo
echo "Nothing else changes. Close this window to cancel."
read -k1 "?Press any key to set it up."
echo; echo

failed=()
if [[ -n "$claude" ]]; then
  echo "Claude Code…"
  "$claude" plugin marketplace remove factory-foreman >/dev/null 2>&1
  if "$claude" plugin marketplace add "$REPO" && "$claude" plugin install factory-foreman@factory-foreman; then echo "  done."; else failed+=("Claude Code"); fi
  echo
fi

if [[ -n "$codex" ]]; then
  echo "Codex…"
  "$codex" plugin marketplace remove factory-foreman >/dev/null 2>&1
  if "$codex" plugin marketplace add "$REPO" && "$codex" plugin add factory-foreman@factory-foreman; then
    rules=$(ls -d "$codexhome"/plugins/cache/factory-foreman/factory-foreman/*/codex/factory-foreman.rules 2>/dev/null | sort -V | tail -1)
    if [[ -f "$rules" ]] && mkdir -p "$codexhome/rules" && cp "$rules" "$codexhome/rules/factory-foreman.rules"; then
      echo "  done."
    else
      failed+=("the Codex rule (expected at $rules)")
    fi
  else
    failed+=("Codex")
  fi
  echo
fi

# The factory-foreman command on PATH: the plugin's own CLI, not an old global install.
# Codex runs `factory-foreman …` by name, so this is what runs after you tap Approve there.
bindir="${PNPM_HOME:-$HOME/Library/pnpm}"
if command -v pnpm >/dev/null && pnpm list -g --depth 0 2>/dev/null | grep -q '^factory-foreman '; then
  pnpm remove -g factory-foreman >/dev/null 2>&1 && echo "  Removed the old global factory-foreman."
fi
if [[ -d "$bindir" ]]; then
  cat > "$bindir/factory-foreman" <<LAUNCHER
#!/bin/sh
# factory-foreman launcher, written by "Set up factory-foreman": runs the newest installed copy of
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
  chmod +x "$bindir/factory-foreman" && echo "  factory-foreman now runs the plugin's own copy."
else
  failed+=("the factory-foreman command (no $bindir)")
fi

# The old relayed card approvals (retired by D67): take back what `relay on` added.
node - "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" "$HOME/.factory-foreman/config.json" <<'EOF'
const fs = require('fs')
const [ claude, foreman ] = process.argv.slice(2)
const edit = (file, change, said = 'Took the old relay setting out of') => {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { text = '{}' }
  let data
  try { data = JSON.parse(text) } catch { console.log(`  ${file} isn't plain JSON, so it was left alone.`); return }
  if (!change(data)) return
  fs.writeFileSync(`${file}.factory-foreman-backup`, text)
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
  console.log(`  ${said} ${file} (backup beside it).`)
}
// Claude Code updates the plugin from main by itself: auto-update for its marketplace.
edit(claude, (s) => {
  const known = (s.extraKnownMarketplaces ??= {})
  const want = { source: { source: 'github', repo: 'alexabreu/factory-foreman' }, autoUpdate: true }
  if (JSON.stringify(known['factory-foreman']) === JSON.stringify(want)) return false
  known['factory-foreman'] = want
  return true
}, 'Turned on auto-update for factory-foreman in')
edit(claude, (s) => {
  const allow = s?.autoMode?.allow
  if (!Array.isArray(allow)) return false
  const rest = allow.filter((r) => !(typeof r === 'string' && r.startsWith('factory-foreman approvals relayed from ')))
  if (rest.length === allow.length) return false
  if (rest.length === 1 && rest[0] === '$defaults') delete s.autoMode.allow; else s.autoMode.allow = rest
  if (!Object.keys(s.autoMode).length) delete s.autoMode
  return true
})
edit(foreman, (c) => {
  if (!c?.approvals || (c.approvals.relay === undefined && c.approvals.relayReplace === undefined)) return false
  delete c.approvals.relay; delete c.approvals.relayReplace
  if (!Object.keys(c.approvals).length) delete c.approvals
  return true
})
EOF
echo
(( ${#failed} )) && finish "Not everything worked: ${(j:, :)failed}. The messages above say why. Fix that and run this again."
echo "All set. Last, in the apps:"
[[ -n "$codex" ]] && echo "  - Codex: restart it, then trust factory-foreman's hooks again: Codex asks after every update. Chats opened before that"
[[ -n "$codex" ]] && echo "    don't run them, so start a new chat for factory-foreman work."
[[ -n "$claude" ]] && echo "  - Claude Code: new sessions load the plugin. From now on it updates itself, a few minutes"
[[ -n "$claude" ]] && echo "    into a session, whenever a new version is merged to main."
finish "That's all."
