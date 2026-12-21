# Changelog

## Unreleased

- OpenCode 2.6.6 now checks for identical reads in the transcript it sends
  to its summarizer. If the earlier read is missing, the later read stays
  in full. The same file and range also match when only one call sets
  the default `limit: 2000`. TokenWise still checks the returned text.
  In five scripted replays per scenario with a 240-line file, estimated
  input plus output tokens fell by 5.4% for the compaction case and 7.4%
  for the default-limit case. A separate replay combining both changes
  used 33,015 tokens instead of 36,792 (10.3% less). When the file changed
  between reads, the new value reached the model in full. These estimates
  cover the test scenarios only.

- pi and OpenCode now treat a read with no `offset` and a read with
  `offset: 1` as the same range when collapsing an unchanged repeat into a
  note. The note replaces a read only when it saves at least
  `economy.minimumSavedTokens`, so a long path can no longer make the note
  cost more than the text. On OpenCode, repeats are matched within one
  session only. In 24 scripted replays of repeated reads, estimated input
  tokens fell from 135,846 to 109,556, with the same reads and answers.
- Looking up a Vitest test by name in a long log now trims the recall
  window after the last complete matching failure. If a later match is
  incomplete, TokenWise keeps the original window. In the
  [Vitest fixture](packages/core/test/fixtures/js/vitest-fail-many.txt),
  querying `item larger than all items in array` returns 221 lines instead
  of 294, with the same six matching failures.

## 2.0.0 (2026-12-14)

First open-source release line: compact tool output on nine hosts and any shell,
recoverable compaction on every host whose plugin interface
allows it (in full on five, assisted on three), and self-evolving filters.

This is the first TokenWise release. The earlier v1.0.1 tag belongs to
[FastCode](FastCode/ARCHIVE.md), which remains available separately.

- **Lean**: each conversation starts with short rules for writing the least
  code that fully solves the task (read what the change touches and guard
  what it could break or expose for users; reuse what the codebase, the
  standard library or an installed dependency already has; nothing
  unrequested; never cut validation, error handling, security, accessibility
  or anything asked for; one small test for new logic), followed by a map of what the codebase
  already defines, folder by folder, so reusing it costs no search. Tests,
  vendored and generated code (an OpenAPI client, a route table) and generic
  names (`main`, `index`, `Route`) are left out of the map, which is at most
  1,500 characters and is built in milliseconds. About 165 tokens of rules,
  plus the map. Claude Code gets them at a new, resumed-without-them, cleared
  or compacted conversation and in every subagent; Codex, CodeBuddy and
  Copilot at a session start; Grok with the first tool result after a start
  or a compaction (it keeps no session-start context); OpenCode and pi after
  their system prompt, the same text all conversation long so the prompt
  cache holds; Hermes before the model call that needs them; DeepSeek Harness
  as one message of its own (`tokenwise-lean`, shown as injected context) in
  the first step of a conversation that does not hold it. On by default;
  `tokenwise lean off` turns it off (`TOKENWISE_LEAN=off` for one run; a
  project's `.tokenwise/config.json` can turn it or its map off). What it puts
  in front of the model is listed with TokenWise's own text in
  `tokenwise report`.
- The catalog of results a compaction removed is smaller. Each line starts
  with the observation_id and names the command without its leading
  `cd DIR &&` steps, in at most 80 characters. A catalog added after the host's own summary (Claude
  Code, Codex, Grok) holds at most 1,200 tokens instead of up to 2,000
  (4,800 on Codex). Catalogs written before still carry their IDs into the
  next compaction.

- Token counts follow what a tokenizer spends on characters other than
  ASCII: about one token for a CJK character or accented letter, two for an
  emoji or a Miscellaneous Technical symbol such as Vitest's `⎯` (a tokenizer
  spends three; counted as two to stay conservative), and one per eight for a
  long run of one symbol, such as a `─` table border. ASCII stays four
  characters a token. Before, every character counted a quarter, so a failing
  Vitest run that was 25% shorter showed 4%; it now shows 21%. What is
  shortened is unchanged.
- A call whose stdout and stderr were filtered apart (`tokenwise run`) counts
  both streams in the card, the jar and `tokenwise report`. Before, the second
  stream's decision was taken for the first journaled again, so a run whose
  stdout passed and whose stderr was shortened showed nothing saved.
- Recall of a command whose output TokenWise never kept (too short to filter)
  says the model already read all of it, instead of only asking for the
  command again.
- The card's share is of the outputs TokenWise shortened only, as RTK counts
  only the commands it handled: *saved 2,973 tokens in this conversation*,
  *90% off*. Before, it was of all the tool output TokenWise saw, so a
  conversation full of file reads and short outputs it left alone showed
  "tool output 1% shorter" even when the outputs it did shorten were 80%
  shorter. The tokens saved are unchanged. The jar's coins, the bar and the
  DeepSeek Harness toast follow it.
- Copilot has the recall tool: the plugin's MCP server offers
  `tokenwise_recall`, so when a shortened output lacks a line the model needs
  it reads the original by the command instead of guessing or re-running.
- Vitest runs that fail are shortened. Its `⎯` rules cost about three
  tokens a character, and between 35 failure blocks they were 31% of a run;
  they become two characters. The tree of failing rows above Failed Tests,
  which the section repeats header by header, becomes a note. Every failure
  block and code frame stays: 8,651 tokens became 5,993. Where a host keeps
  stderr apart (`tokenwise run`), the failure blocks, which Vitest prints
  there alone, are recognized too. (RTK 0.49 cannot parse Vitest 5's report
  and passes on three lines with no failure in them.)
- A step that echoes its exit status (`cmd; echo "exit=$?"`,
  `cmd | tee log; echo "EXIT=${PIPESTATUS[0]}"`) or a `pwd` no longer stops
  a compound command from being filtered: each prints one line that is found
  in the output, once, like a literal `echo`. A failing Vitest run that Grok
  ran this way had passed unshortened (5,047 tokens).
- Recall by command says so when TokenWise passed that output on unchanged:
  the model read all of it, and lines the command itself cut (`| tail -60`)
  were never printed. Before, it only said nothing was kept, and Copilot
  tried three more times.
- pytest 9 runs with subtests are filtered: the summary's
  `26171 subtests passed` stopped the filter, so a 75 KB run passed
  unshortened, and `-v` prints a test's name alone as its subtests start,
  which now goes like a passing row.
- pytest failures of one test function (subtests, parametrized cases)
  repeat its source and arguments in every block. From the second block on,
  the lines identical to the first one at the same place fold into
  `[72 lines identical to the first failure omitted]`; headers and `E` lines
  stay. On 22 failing subtests, 75 KB became 15 KB with every assertion kept.
  In a `| tail` slice the whole blocks fold against the first whole one.
- A pytest step whose exit status the output does not show (steps on lines
  of their own, after `;`) is read by the status its summary line agrees
  with, so it is filtered after the command too, not only when
  `tokenwise run` marked the steps.
- The recall tool also reads a command's output by the command that
  produced it (`command: "python3 -m pytest -v"`), so the model can get what
  a filter left out before any compaction, without an ID and without any
  text added to the output. Any output TokenWise kept is found, shortened or
  not, since the model cannot tell which were. The latest run of the command
  in the conversation answers; a command TokenWise rewrote before it ran is
  found as the agent wrote it; a command not found is answered with the ones
  there are. `tokenwise recall --command` does the same in a shell. On pi the tool
  is declared once an output was shortened, not only after a compaction.
  In a test asking for the 17th and 23rd of 60 passing tests after
  `pytest -v`, six of nine agents read them back this way.
- pytest piped through a window that shows the whole run
  (`pytest -v 2>&1 | tail -40` of a short run, `| head -100`,
  `| sed -n '1,80p'`) is filtered as the run itself: the session banner
  no longer counts as a diagnostics section, and the summary line tells
  whether it passed, since the exit status is the window's. Before, such
  output passed unshortened; agents pipe test runs like this often
  (a real DeepSeek Harness run: 641 → 159 tokens, the failure kept verbatim).
- OpenCode and pi: a conversation continued in a new process
  (`opencode run --continue`, `pi -p --session-id`, a restart) no longer
  journals its earlier file reads again. In a 14-turn session OpenCode had
  journaled one read up to 12 times. The savings the card and the report
  show count each tool call once, whatever any host journals.
- Grok: output with colour codes is filtered. `ls` colours its names in
  Grok's shell, and Grok shows the model the output without the codes; that
  copy no longer matched what TokenWise checked it against, so every coloured
  output was left whole.
- A step that uses a variable an earlier step set is filtered:
  `S=/tmp/run; ls -la $S; grep -rn TODO $S` reads as
  `ls -la /tmp/run` and `grep -rn TODO /tmp/run`. Agents write this often,
  and before, the `$S` stopped every filter. Only plain values
  count (no spaces, globs, `~` or `$(…)`), and only where the step cannot run
  without them (`a || S=x; ls $S` does not count). A name set any other way
  (`read`, `source`, `S=$(pwd)`) is unknown from then on. The command still
  runs exactly as written.
- pytest options given in `PYTEST_ADDOPTS` are read instead of stopping the
  filter: `PYTEST_ADDOPTS='-p no:cacheprovider' python3 -m pytest -v`, which
  Codex writes, is filtered like `python3 -m pytest -v`. Live output there
  (`-s`, `--capture=no`) or a value not written out (`"$OPTS"`) still leaves
  the output whole, and in a compound command an earlier
  `export PYTEST_ADDOPTS=…` counts too. Filter runtime `static-v18`.
- Compound commands are filtered step by step: each step's part of the
  output goes through that step's own filter, and the command runs exactly
  as written. Where TokenWise runs the script (Codex, CodeBuddy, a wrapped
  Claude Code call), the script prints a mark before each step, which
  TokenWise removes, so even `pytest; git diff` splits; exit statuses, `$?`
  and `set -e` are unchanged. On the other hosts the model's own separator
  lines (`echo "=== log ==="`) and steps that print nothing (`cd`, `export`)
  split the output. `git diff | head -100` is read by the `git diff` filter;
  `| tail` keeps a pipeline whole. Anything uncertain stays whole. Records
  say how many steps were filtered (`parts`). Filter runtime `static-v17`.
- 68 more built-in filters, 97 in all, in TokenWise's own style and under the
  same contract (every problem line, total and summary kept; every removal
  counted; unknown lines and anything colored pass through). They cover the
  commands RTK covers: GitHub CLI, `diff`, jj, Jest/Vitest, Playwright, Next,
  Angular, pnpm list/outdated, Turborepo, Prisma, Prettier, mypy, pyright, ty,
  Ruff's concise text, pre-commit, uv, Poetry, Bundler, Composer, RuboCop,
  Minitest, PHPUnit, `go build`, C/C++ compilers, Swift, xcodebuild,
  PlatformIO, Trunk, Gradle, Spring Boot, Liquibase, dotnet, mix, Docker and
  Compose tables, kubectl, Helm, skopeo, AWS and gcloud JSON, Terraform and
  OpenTofu, Pulumi, Ansible, psql, wc, ast-grep, df, du, ps, stat, ping, rsync,
  systemctl, iptables, Homebrew, go-task, jq, Quarto, hadolint, ShellCheck and
  yamllint. Commands whose output has nothing safe to remove (eslint's
  stylish text, rspec, golangci-lint, sops, curl, ssh and others) are left
  whole. Filter runtime `static-v15`.
- Grok and Copilot outputs too long for the model are filtered too: Grok's log
  of the whole output (over about 20 KB Grok shows only its first and last
  10 KB) and the file Copilot saves (over about 19 KB it shows a 500-character
  preview) are filtered, and the result replaces the cut text when it is
  shorter. A 160 KB failing test run reaches the model as under 1 KB, failure
  included.
- Savings count an output only up to what the agent would have shown its model
  at once, in the agent's own unit: 30,000 characters in Claude Code and
  CodeBuddy, 50,000 in Hermes, 48,000 in DeepSeek Harness, 40,000 bytes in
  Codex (10,000 tokens), 20,000 in Grok, 19,000 in Copilot. Before, one 6.7 MB
  grep counted whole (Claude Code shows the model 30,000 characters of it) and
  made a conversation's "tool output X% shorter" look smaller still, and a
  huge output shortened counted as saved in full. Where the agent shows its own
  cut, preview or compaction instead (Grok, Copilot), savings count from that:
  a Copilot output saved to a file counts as the 500-character preview Copilot
  showed. The card, `tokenwise saved`, the dashboard, the report, rule savings,
  learning gains and "tokens left" all count this way.
- pi's footer follows the scan it starts at startup instead of showing the
  previous scan's "ready to learn" for up to 15 seconds.
- What an agent has told (a learning run, a switch-off) is kept in the fallback
  folder when the main one cannot be written, so it is not said again every
  turn, and is taken under a lock, so two agents ending a turn at once do not
  both say it.
- When the monitor switches a learned rule off (the agent kept asking for the
  original output), every agent says so once: on the turn-end card ("Switched
  off: rule …, since …"), at its next start, in DeepSeek Harness's toast, and in
  pi's /tokenwise panel, which keeps listing it while it stays off. A rule a
  rollback brought back is not announced. For a week after, TokenWise no
  longer suggests learning that rule's command again.
- Commands that set up their environment first are filtered like the bare
  command: `source venv/bin/activate && pytest`, `. .venv/bin/activate &&`,
  conda's `source …/bin/activate env &&`, `source ./.env &&`, `export
  PATH=$PWD/venv/bin:$PATH && …` and `PATH=…:$PATH pytest`, with or without a
  `cd` before them. Each setup step prints nothing when it succeeds; `$NAME`
  is read only inside a variable assignment, and anything else (`;`, `$(…)`,
  `nvm use`, a bare `cd app`) still passes through untouched. A pytest run with
  `PYTEST_ADDOPTS` in the command is left whole, since it may turn on `-s`.
- pytest runs stopped by collection errors (every test module fails to
  import, exit status 2) are filtered too: the first error stays whole, and in
  each later one the lines identical to it (the import hint, `Traceback:`, the
  importlib frames) become a counted note; every error line, module name and
  the final count stay. `docker compose build` and `docker-compose build` read
  like `docker build`, keeping Compose's service rows. `prisma migrate status`
  against a database that has applied none of the migrations keeps the first
  and last names of its pending list and counts the rest. Filter runtime
  `static-v16`.
- Found by running every built-in filter on all nine agents: OpenCode's plugin,
  a copy of TokenWise's bundle, stayed at the version it was set up with; it
  now catches up when OpenCode starts a session (and `tokenwise doctor` says
  when it is out of date). Grok drops carriage returns from the output it
  shows the model, and TokenWise left any such output (CRLF text, `\r`
  progress) unfiltered; it now filters the text Grok shows. Copilot trims the
  output's leading spaces, so psql tables and `next build` were not
  recognized there; both now are.
- Codex and CodeBuddy route a command through TokenWise before it runs only
  when a filter reads it; `make`, `mvn`, `docker build`, `docker`/`kubectl
  logs`, `pip install` and `yarn` were missing from that list, so their
  filters never ran there. Filters now declare their commands themselves.
- `tokenwise saved` and `tokenwise dashboard` show what TokenWise saved you:
  the tokens the model did not have to read, this week, in the last 30 days or
  since you installed it, today, per day, and in which agents. In the terminal
  a pixel jar fills with falling coins and the number appears in pixel digits
  (plain text when piped; `--json` for the numbers). In the browser the same
  jar fills as it saves more, a coin dropping in whenever today grows; light
  and dark. The page only reads, listens on 127.0.0.1 only,
  answers only its own host name and the random token in the address it
  prints, and ships inside the CLI.
- A new logo and colours (Cyber Mint): a mint pixel jar of gold coins on ink,
  the jar people already see in `tokenwise saved`, the dashboard and the card at
  the end of an answer, whose coins are gold now too. The README, the dashboard,
  the DeepSeek Harness plugin icon and every image and video in `media/` use it;
  `media/video/tokenwise-promo-en.mp4` is a new 35 s promo of TokenWise in all
  nine agents.
- Everything TokenWise shows is in English, whatever the locale: the card at
  the end of an answer, pi's status bar, the DeepSeek Harness toasts and
  plugin page, `tokenwise saved` and the dashboard (which still switch to
  Chinese when asked: `--lang zh`, the page's 中文 button).
- At the end of an answer, every agent says what TokenWise saved in the
  conversation, when that grew, as a small card in TokenWise's mint: a jar
  with as many coins as the share saved, *TokenWise · saved 2,973 tokens in
  this conversation*, and a bar for *tool output 90% shorter*, the share
  being of all the tool output TokenWise saw. Claude Code, Codex, CodeBuddy
  and Grok show it from their Stop hook, Copilot in its timeline, OpenCode as
  a toast, Hermes in its TUI's status line or with the answer in its classic
  CLI; colour where the agent shows it (not Grok, Copilot or OpenCode;
  `NO_COLOR` turns it off). In pi the card fills above the editor as you
  watch (the coins drop in, the number counts up) and stays until the next
  prompt; its status bar says *TokenWise saved 5.8k tokens*. DeepSeek Harness
  says it as a toast in its Web UI, and TokenWise's toasts there now take
  turns instead of covering each other.
- The agents' own search tools are laid out too, losslessly: CodeBuddy's
  `Grep` and `Glob` (a one-line JSON array of absolute paths or ripgrep rows)
  and OpenCode's `glob` and `grep` now come back with their common directory
  said once, paths grouped by directory and rows by file, every path and row
  kept. A CodeBuddy call made from code
  in its REPL is left alone, since that program reads the array. Copilot's,
  Grok's and Hermes's own searches are already grouped or short, so they pass.
- A command the agent runs in the background is filtered too, when the agent
  reads its output later and that read holds the whole output of the finished
  command: Claude Code's task output file (read whole, or `cat`), CodeBuddy's
  `TaskOutput`, Grok's `get_command_or_subagent_output`, Copilot's
  `read_bash`, DeepSeek Harness's `job_output` and Hermes's `process_manage`
  wait. The output is filtered as the command that started it; a command still
  running, cut, read in part, or read before, is left alone.
- Hermes also hands background-process output to the hook TokenWise uses for
  its terminal, but only the last 200 to 2,000 characters of it; TokenWise no
  longer treats such a tail as a whole output.
- Every tool's result passes through TokenWise, not only shell output: file
  reads, web fetches and searches, subagent reports and MCP tools are
  journaled as they are, so the share in the end-of-answer line is of
  everything the model read.
- What TokenWise says it saved (the card at the end of an answer, pi's status
  bar, `tokenwise saved`, the dashboard) is what the shortened outputs saved:
  each original minus what the model read. `tokenwise report` lists beside it
  what TokenWise itself puts in front of the model, and the net: its text in
  every request (the recall tool, on pi only once a compaction showed it, and
  the skill's listing on OpenCode and Hermes) once per conversation, each
  recall's answer, and what a compaction added (the catalog, the part of a
  checkpoint beyond the host's summary, the note at a cut). Compaction records
  now keep what they added (`addedTokens`).
- TokenWise's text in every request is a third of what it was (about 170
  tokens instead of 520 on Claude Code): a shorter recall tool description and
  parameters, no MCP server instructions (the catalog after a compaction says
  when to recall), and the `tokenwise` skill, `/tokenwise:learn` and
  `/tokenwise:rules` are for the person to call only (`/tokenwise`,
  `$tokenwise` in Codex: `disable-model-invocation`, and
  `policy.allow_implicit_invocation: false` for Codex), so the model's skill
  list does not carry them. OpenCode and Hermes cannot hide a skill yet.
- pytest output loses the session header's environment lines (platform and
  versions, cache and root paths, config file, plugins, asyncio mode);
  `collected N items` and plugin lines such as a random seed stay. A long
  `git status` lists its files as the rows `git status --short` prints (one
  `XY path` row each, a file staged and changed again as one `MM` row), under
  one legend line, with the branch, ahead/behind and merge or rebase state
  lines as they were and no usage hints; with fewer than three files only the
  hints go. In a `| tail` slice of a pytest run, the note on omitted passing rows
  is a line of its own also when the agent strips the output's last newline
  (Claude Code does). Filter runtime `static-v14`.
- A file read again, unchanged (same file, same range, same text), while the
  earlier read is still in the model's context, is sent as one line pointing
  back to it; asked again right after, the model gets the whole text. Claude
  Code, CodeBuddy, Grok and Copilot decide when the read returns, from their
  own record of what the model has (no compaction or clearing since; on Grok
  within two of your prompts, on Copilot within five minutes); OpenCode and pi
  decide anew for every request on the list they are about to send, so once
  a compaction drops the earlier read, the later one is sent whole. Hermes
  already does this itself; DeepSeek Harness and Codex send every read whole.
- GitHub Copilot CLI joins as the ninth agent (`tokenwise setup copilot`): a
  `postToolUse` hook replaces the model's copy of a bash result, failed
  commands included. Where Copilot shortened the output itself, TokenWise works
  on the original Copilot kept and replaces Copilot's version only when its
  own is shorter. The startup notice shows in Copilot's timeline, `/tokenwise`
  opens the skill, and `tokenwise doctor --probe` covers Copilot too.
- `tokenwise doctor` starts with your agents: for each, whether TokenWise's
  plugin is on in that agent's own settings, whether its `tokenwise` skill is
  current, and when TokenWise last saw one of its commands. `tokenwise doctor
  --probe` goes further: it asks each agent, without a terminal and allowed only
  that command, to run `tokenwise probe <mark>`, and passes it only when the
  agent's own TokenWise records hold that command. `tokenwise setup` ends by
  suggesting it. DeepSeek Harness runs prompts in its own app only and is
  skipped.
- OpenCode and Hermes show the startup notice too (a learning run finished,
  a command keeps coming back long): a toast in OpenCode, a line posted into
  the conversation in Hermes, both from the new `tokenwise notice <agent>`.
  In Grok the notice now appears at the end of a new session's first turn:
  Grok showed a startup message only when the session was reopened.
- Learned rules leave alone what the agent looked up (`grep`, `ls`, `find`,
  `git diff`/`show`/`log`, `curl`, ...), as they do file contents: its output is
  the answer the agent asked for. Such commands are not evidence, are never
  suggested for teaching, and `tokenwise teach` says why.
- Teaching happens in a private temporary directory, so in an agent's sandbox
  (Codex, DSH, Claude Code's) only `tokenwise teach keep` needs escalated
  permissions, and it finds the workspace even when the sandbox had a TMPDIR
  of its own. `teach keep` and `teach preview` verify against the data
  directory, never against checker files the teaching agent could edit; a
  `teach` with nothing to teach leaves a teaching in progress alone; reading a
  file (`cat`, `sed -n`) is refused with that reason.
- Commands are grouped past wrappers and their options (`nice -n 10 make`,
  `sudo -u pg psql`, `env FOO=1 npm test`, `timeout 60 npm test`), and a
  script with a subcommand is a tool of its own (`python manage.py test`,
  `node --test`). Quoted text no longer splits a command into steps when
  telling lookups and file reads apart.
- Learning with Codex works with current Codex releases, which dropped
  `--full-auto`: the learner runs with `--sandbox workspace-write`.
- In an agent's sandbox (Codex, DSH), a `tokenwise` command that cannot write
  its data says so in one line and asks to be run again with escalated
  permissions, instead of failing with a stack trace; `tokenwise checkup` works
  there as it only reads.
- Every `TOKENWISE_*` setting can also be written `TW_*` (`TW_HOME`,
  `TW_DISABLE`): Codex and DSH drop variables with TOKEN in their name from the
  shells they run, so `tokenwise` commands there never saw `TOKENWISE_HOME`.
- The `tokenwise` skill, which `tokenwise setup` installs in every agent
  (`/tokenwise`, `$tokenwise` in Codex): a checkup of what TokenWise shortens
  and which commands are worth teaching it, and teaching a command with the
  person watching. Their agent writes the rule (`tokenwise teach`), shows the
  before and after on their own recorded output (`tokenwise teach preview`),
  and keeps it only on their yes (`tokenwise teach keep`, verified exactly
  like a learning run and marked as taught). The Codex plugin no longer ships
  its own copy. The startup notices name what was learned and point to the
  skill.
- TokenWise's own output (a checkup, a preview) is never shortened, and is
  not evidence to learn from.
- New filters, each with a written contract (`tokenwise filters`) and real
  captured outputs in the conformance corpus (filter runtime `static-v13`;
  every earlier case unchanged):
  - `git-log` (a long bare `git log` or `git log --oneline`: first and last
    commits kept, the middle counted; commits mentioning errors, conflicts or
    reverts always kept; a log the agent scoped itself, with a count, a time
    window, a search, a range or a path, stays whole) and `git-blame` (repeated hash, author and date
    dropped within a run; every line number and code line kept).
  - `search-context`: grep/rg/git grep `-A/-B/-C` output grouped by file,
    losslessly.
  - `pip-install` and `yarn-install`: dependency-resolution, download and
    progress rows counted; named requirements, warnings and errors kept.
    npm's non-TTY output has nothing safe to remove and is left alone.
  - `docker-build` (BuildKit progress rows counted; every step header and
    every line a step printed kept) and `container-logs` (`docker logs`,
    `docker compose logs`, `kubectl logs`: runs of identical lines folded,
    problem lines never).
  - `make` (idle sub-make directory lines and up-to-date messages counted)
    and `maven` (download and transfer progress counted; a first build went
    from 142 KB to 2 KB).
- `pytest` reads runs behind `| tee` (the summary decides the outcome) and
  folds passing rows in `| tail` and `| head` slices.
- `git-show`: `git show <commit>` and `git log -p` keep every commit header
  and message verbatim and preview oversized hunks exactly as `git diff`
  does; merge diffs and other layouts pass through. `git diff` and `git show`
  limited to paths (`git diff -- a.ts`) stay whole: that is how the agent
  reads a long hunk a broader diff previewed.
- Every filter is TokenWise code under the MIT license: the 63 declarative
  rules adapted from RTK are gone, with their Apache-2.0 notices. Filter runtime
  `static-v12`: the remaining conformance cases are unchanged.
- Claude Code filters failed commands outside bypassPermissions mode too:
  PostToolUse sees only successful calls, so a command is wrapped in
  `tokenwise run` (and allowed) when it is one simple command the user's own
  permission rules allow and no deny or ask rule could match. Anything else
  runs as written. (RTK solves the same problem by reimplementing each agent's
  permission checks; this is the conservative part of that.) A trailing
  `2>&1` counts as one simple command.
- Commands worth learning from are named by the command inside a loop or a
  condition (`for t in …; do pytest …; done` reads as `pytest`, not `for t`).
- Commands are recognized behind runner prefixes, as RTK and snip do:
  `uv run`, `poetry run`, `pipenv run`, `pdm run`, `rye run`, `hatch run`,
  `bundle exec`, `time` and leading `VAR=value` assignments.
- Learning from every agent: `tokenwise learn --learner L` starts a run in
  the background (`learn status`, `learn cancel` follow and stop it). Claude
  Code, CodeBuddy and Grok get `/tokenwise:learn` and `/tokenwise:rules`;
  Codex gets a `tokenwise` skill. At startup these plugins say once when
  recorded output is worth learning from and when a run finished. New
  learners: `codebuddy` and `grok`, with the shell limited to `./check` and
  `./try`.
- Fixed:
  - Claude Code, Grok and Hermes now pass every shell output they report
    after the fact through the full decision, not only commands a built-in
    filter recognizes: a learned rule for a project's own script, or for
    output piped through `tail`, never reached those agents, and they
    recorded no evidence for it.
  - Claude Code cuts Bash output over 30,000 characters, saves the whole of
    it and shows the model a preview. TokenWise filtered the cut text as if it
    were complete; it now filters the saved whole output, and replaces the
    preview only when the result is shorter than the cut.
  - Grok names a new session's start `new`; the startup notice now fires there.
  - The `/tokenwise:learn` and `/tokenwise:rules` commands no longer paste
    their arguments into the shell command: CodeBuddy fills empty arguments
    with the command's own name.
  - `tokenwise setup`: DeepSeek Harness installs with `-w` (pnpm before 11
    refuses to add to a profile's workspace root without it), and CodeBuddy
    drops TokenWise's cached copy first, which it otherwise reinstalls
    unchanged when the version is the same.
- Learned rules never shorten file contents: output of `cat`, `head`, `tail`,
  `sed`, `bat`, `jq` and similar readers (not when they read a pipe) is left
  to the built-in filters, and is not shown to learners.
- `tokenwise setup [agent...]` adds TokenWise to every supported agent found
  on PATH (or the ones named) with each agent's own plugin commands, printing
  each one first (`--dry-run` only prints); `tokenwise uninstall [--purge]`
  takes it out again. From a checkout the plugins come from the checkout; from
  the published package, the marketplaces from GitHub, pi and DeepSeek
  Harness from npm, and OpenCode and Hermes from copies the CLI package
  carries.
- The Claude Code, Codex, CodeBuddy and Grok plugins say at startup when the
  `tokenwise` command is missing, instead of doing nothing silently (Codex
  asks to trust the changed hooks again).
- Names: packages `@tokenwise/*`, the `tokenwise` command (alias `tw`), plugin
  ids `tokenwise@tokenwise`, the `tokenwise_recall` tool, data in
  `~/.tokenwise` (`TOKENWISE_HOME`) and `TOKENWISE_*` variables. The
  configuration has an `output` section (compact output and learning) and a
  `compaction` section (`TOKENWISE_OUTPUT`, `TOKENWISE_COMPACTION`). Learned
  rules get their helpers as `tw`. The filter runtime is `static-v11`.
- Recoverable compaction: when pi or DeepSeek Harness compacts, tool results in the
  compacted span are saved and replaced by references with a 320-byte
  excerpt; the host's own summarizer reads the span in full and keeps the
  findings; the checkpoint keeps
  the user's messages verbatim and lists the references; `tokenwise_recall`
  reads any of them again (exactly, or a window of up to 8 KB around a
  string or around a line, numbered, or the complete original TokenWise
  shortened). A checkpoint that is
  not smaller, or any failure, leaves the compaction to the host. On pi
  through `session_before_compact` (references also stored in the compaction
  entry); on DeepSeek Harness by wrapping `summarize` of each preset's
  compaction engine, and the tool-result pruner keeps the complete text of
  results it cuts. `compaction.mode`, `TOKENWISE_COMPACTION`; `/tokenwise`,
  `tokenwise report` and `tokenwise doctor` report it. Each reference names the call that
  produced it (command or path), and the catalog lists every reference of a
  long session within 8% of the span's tokens (only the newest 40 in full,
  older ones by their call), instead of the newest 200. A result DeepSeek
  Harness's pruner had cut is referenced by its complete text. On pi, a
  summary that fails is redone with pi's own instructions and the references are kept; a
  checkpoint that falls back records the error in the journal.
  A compaction right after another, whose span is mostly the previous
  checkpoint, lists the carried references by their call alone when the full
  catalog leaves no room for a summary, instead of falling back to the host's
  summary, which dropped every observation_id.
- Recoverable compaction on every host whose plugin interface allows it, in two tiers
  (`tokenwise doctor` shows which). **Full** (the checkpoint replaces the host's
  summary): OpenCode through its experimental compaction hooks
  (`session.compacting`, `chat.messages.transform`, `text.complete`, plus a
  `tokenwise_recall` plugin tool); Hermes as a context engine
  (`context.engine: tokenwise`) that is Hermes's own compressor with the
  checkpoint, recall as an engine tool, and results Hermes shortened outside
  the summary marked with their ID; CodeBuddy through a mod in the plugin
  (`session.append` rewrites the stored summary, recall is a mod tool).
  **Assisted** (the host keeps writing its summary; a new `compactionContext`
  capability): Claude Code (`SessionStart(compact)` adds the catalog under its
  10,000-character limit, read from the transcript, the subagent's when a
  subagent compacted; PreCompact adds a line to the summarizer's
  instructions), Codex (`SessionStart(compact)` with a raised
  `additionalContextLimit`; the catalog shows the code-mode call) and Grok
  (PostCompact reads the span from the session's `updates.jsonl`, which also
  covers automatic compaction in segments mode, where Grok writes no
  `compaction_requests/`; the next tool result, or Stop, carries the
  catalog). Their recall tool is the plugin's MCP server. Each
  assisted catalog lists every reference of the session, since hosts drop
  the previous one. Verified on each host with a real model.
- `tokenwise mcp`: a dependency-free MCP server (stdio) with `tokenwise_recall`
  (read-only annotations, so Codex runs it without asking); `tokenwise recall`;
  `tokenwise shadow checkpoint|catalog|instruction|tool` (JSON on stdin) for
  adapters that are not JavaScript or run outside the host. The service
  behind them (`shadowCheckpoint`, `shadowCatalog`, `recallFromJournal`) is in
  `@tokenwise/mechanisms`; `docs/adapters.md` explains how to connect a
  new agent.
- A command ending in `2>&1` or `| tee <file>` (agents add them to most
  test runs, as in `cd /repo && python3 -m pytest -v 2>&1 | tee run.txt`) is
  recognized like the command without them; before, its output passed
  through unfiltered.
- A shortened output carries no text of TokenWise's own: the model reads the
  projection alone. Its original stays saved; once a compaction takes it out
  of the conversation, the catalog names it and the recall tool reads it.
- A program given by its path (`.venv/bin/pytest`,
  `/opt/homebrew/bin/python3 -m pytest`, `/usr/bin/git diff`) is recognized
  by the built-in filters like the bare name; learned rules still see the
  command as written.
- A recall query that does not occur exactly is matched again ignoring
  case: Kimi K2.6 on OpenCode searched a spec it had read for "archived"
  where the text said "Archived", and got nothing.
- Recall on a line longer than its 8 KB window (minified JSON, a
  JSON-escaped log) returns the part around the match, not the line's start.
- An assisted catalog under a tight limit (Claude Code's 10,000 characters)
  gives fewer lines an excerpt when that lists more IDs: 128 instead of 43
  in a 1,000-result session.
- A recall through `tokenwise mcp`, which does not know its session, is journaled
  under the session whose checkpoint (or output decision) holds the ID, so
  `tokenwise report` and learning count it.
- A compaction whose span has no tool result to keep records `standard`
  with reason `nothing-recallable` instead of an empty catalog.
- A `TOKENWISE_HOME` gets its own sandbox fallback directory in `$TMPDIR`
  (`tokenwise-<uid>-<hash>`); before, every home shared one, so a separate
  home (a test, a second profile) read journals other homes' sandboxed
  sessions kept there.
- CodeBuddy: an automatic (emergency) compaction's summary, stored as a user
  row with `input_text` and no inner `<summary>`, is rewritten like a
  `/compact` one; before, TokenWise skipped it. The mod starts `tokenwise` through
  `/bin/sh` or `cmd.exe` when CodeBuddy's launcher does not find it on PATH.
- Claude Code, CodeBuddy Code and Grok Build plugins (`adapters/claude-code`,
  `adapters/codebuddy`, `adapters/grok`; the checkout is a marketplace for
  each), all running `tokenwise hook <host>`. Claude Code: `PostToolUse` replaces a
  successful Bash call's output, and in `bypassPermissions` mode `PreToolUse`
  wraps commands in `tokenwise run`, so failed calls are filtered too; it never
  returns a permission decision. CodeBuddy: `PreToolUse` wraps commands in
  `tokenwise run` with no permission decision (CodeBuddy checks the command as
  written, so allow and deny rules keep working; its `PostToolUse` carries no
  output). Grok: `PostToolUse` replaces the model's copy of a shell result,
  failed commands included. The Claude Code hook leaves Grok's and
  CodeBuddy's events to their own plugin. Journal records of result-replacing
  hooks have `delivery: "result-hook"`.
- OpenCode plugin (`@tokenwise/opencode`, one file for
  `~/.config/opencode/plugins/`): `tool.execute.after` replaces a recognized
  bash result before OpenCode stores it, failed commands included; output
  OpenCode already cut, and timeouts, pass through.
- Hermes Agent plugin (`adapters/hermes/tokenwise`, Python): hands
  `transform_terminal_output` to `tokenwise hook hermes`, before Hermes limits,
  strips and redacts the output; output Hermes cut, stopped commands and
  background output pass through; `pre_tool_call` (observed, no directive)
  supplies the session ID. Fail-open when `tokenwise` is missing or slow.
- Self-evolving filters: the engine keeps the original of every complete
  shell output as evidence (`output.evidence`), with its stream layout.
  `tokenwise evolve --learner pi|dsh|claude|codex|<command>` writes a workspace
  with the most promising evidence, runs the learner, replays every recorded
  observation with the current and the proposed rules plus a set of
  preservation requirements, and adopts the proposal only if every
  requirement holds, no rule fails, and the total saving grows with no
  observation saving less. Learned rules run before the built-in filters, in
  a sandboxed V8 context, and a result that drops a diagnostic line or has an
  invalid source map is discarded. `tokenwise rules` lists, shows, switches off and
  rolls back adoptions; `output.learnedRules` switches them off.
- Learning from the hosts' own interfaces. pi: `/tokenwise` opens a panel
  (savings, learned rules and their use, commands worth learning from, a run
  in progress; `l` learn, `c` cancel, `r` roll back, `o` off/on), the status
  bar follows a run, and pi announces its result; the learner is pi on the
  session's model. DeepSeek Harness: a *Self-evolution* section on the
  plugin's Plugins page (Web and Desktop) with **Learn now**, live progress,
  the learned rules with a switch and **Roll back**, a toast when a run
  ends, and one when recorded output becomes worth learning from (the scan
  runs again two minutes after new output, otherwise every ten; commands
  newly worth learning from are named first); the learner is DSH headless on the default model and the profile's
  providers. Both run learning as a separate process (one at a time across
  hosts, 20 minutes at most, cancellable); running sessions use adopted rules
  from their next output on. `/tokenwise learn | cancel | rules | rollback |
  off | on` on both hosts.
- Verification holds observations back: the learner sees at most 70% of each
  command's observations, and a proposal whose improved commands save
  nothing more on the held-back ones is rejected (`did-not-generalize`).
- In-use monitor: a learned rule whose original the agent asks
  `tokenwise_recall` for 3 times and in at least 1 of 5 uses is switched off
  (an adoption that can be rolled back), and the next learner is told.
- Switching learned rules back on restores the ones in use when they were
  switched off.

- `@tokenwise/core`: the deterministic output filters of the TokenWise
  research runtime — 17 shell-output filters plus 2 host-native search
  formats, all TokenWise code — source maps, the strict-shrink admission rule
  and command normalization, with no host dependency. A conformance corpus
  pins them byte-for-byte to the research runtime; `static-v12` keeps every
  research-runtime result and adds `git-show`.
- `@tokenwise/protocol`: host capability vocabulary, verified host profiles
  and mode negotiation (`off` / `observe` / `apply`).
- `@tokenwise/store`: private journal, content-addressed original store with
  retention, and configuration (a project's file can only lower the mode).
- `@tokenwise/mechanisms`: the compact-output engine (save original → journal →
  deliver projection; fail-open) and session receipts.
- `@tokenwise/cli`: `tokenwise run`, `tokenwise hook codex|claude|codebuddy|grok|hermes`, `tokenwise report`, `tokenwise doctor`,
  `tokenwise filters`, `tokenwise show`, `tokenwise gc`.
  `tokenwise <command> --help` prints the usage, and an unknown option prints one
  line (exit 2) instead of a stack trace.
- `@tokenwise/pi`: pi package (`pi install npm:@tokenwise/pi`) using
  `context_edit`, so pi's session keeps the original output; status bar,
  `/tokenwise`, `--tokenwise` flag. Tested on pi 1.1.0 and 1.2.0.
- `@tokenwise/dsh`: DeepSeek Harness 0.2.x bundle, installable from the
  Plugins page or `dsh plugin add`; filters the `bash` tool in
  `tools/post-execute` before DSH's spill policy; live Mode setting on its
  Plugins page; `/tokenwise`; display metadata and icon. Tested on
  0.2.0-rc.2 and 0.2.1-alpha.2 (CLI and Web UI on macOS and Linux, the
  Desktop app on macOS: the signed 0.2.0-rc.2 release and a 0.2.1-alpha.2
  build).
- Native search tools: results of pi's `grep` / `find` and DeepSeek
  Harness's `grep` / `glob` are laid out losslessly (`native-grep`,
  `native-glob`): rows grouped by file, paths by directory, every match,
  line number, path and notice kept. They go through the same admission,
  original store and journal as shell output.
- Subagents: both plugins filter the `bash` output of subagents (DSH's
  in-process `subagent` / `subagent_fork`; pi subagent extensions that start
  `pi` processes). A `session/subagent` journal record links each subagent
  session to its parent, so `/tokenwise`, pi's status bar and
  `tokenwise report --session` include what subagents saved. On pi the parent's
  session ID is handed to direct child processes only, so `/new`, `/resume`
  and `/fork` never count as subagents.
- `adapters/codex`: Codex plugin whose `PreToolUse` hook wraps recognizable
  shell commands in `tokenwise run`; the repository doubles as a Codex marketplace.
- The published packages are self-contained bundles with their licenses and
  notices; `e2e/` installs them into published host releases and runs real
  sessions, the DSH Web UI and Desktop app, and pi's TUI (CI on Ubuntu and
  macOS).
