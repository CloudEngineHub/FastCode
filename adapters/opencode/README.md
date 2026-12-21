# TokenWise for OpenCode

## OpenCode 2

Verified with OpenCode 2.6.3. The plugin registers `ctx.tool.hook("execute.after")`
for direct `shell`, `glob` and `grep` calls. It saves the original text before
shortening the model-facing text. The structured output, metadata and separate
exit-code message stay intact. Code mode, interrupted or truncated results,
attachments and unrecognized layouts pass through unchanged. Shell commands
appear as `bash` in the TokenWise journal, as on V1.

On OpenCode 2.6.4, the session context hook also shortens repeated text
reads. A note replaces a read only when the same path, line range and text
are still visible in that request. The next read goes through in full.
OpenCode keeps the original messages. Only shortened reads are journaled
on V2, once per call even when the session resumes.

On OpenCode 2.6.6, omitting the line limit and setting it to the default
of 2,000 count as the same range. The same check runs on the transcript
sent to the summarizer. It keeps the first copy present in that transcript
and lets OpenCode generate its own summary. Turning off compaction in TokenWise
disables this extra check.

Lean prompts, compaction checkpoints, `tokenwise_recall` and toasts below
are V1 features. Use
`tokenwise show <sha256>` to read a stored original on either version.

## OpenCode 1

The same bundle uses OpenCode's V1 `server` entrypoint (supported since
1.18.29). Verified filtering with 1.19.4 and 1.19.6. Its `tool.execute.after` hook receives each `bash`
result before OpenCode stores it and the model reads it; when a TokenWise
filter recognizes the output (test runners, compilers, `git status/diff`,
`grep`/`rg`, `find`, `ls`, build tools, …) the result is replaced by a
smaller, deterministic projection. The original is saved under
`~/.tokenwise` first. The command runs as the model wrote it, so OpenCode's
permissions are untouched.

Verified against OpenCode 1.19.4 in real `opencode run` sessions:

- A failing `pytest -v` run (150 passed, 1 failed): the model read 1,243
  bytes instead of 13,326 and still named the failing test and its
  assertion; a passing run went from 12,659 to 576 bytes. Failed commands are
  filtered like any other.
- OpenCode's own display (`metadata.output`) keeps what the command printed;
  its session database stores what the model read, and `tokenwise show <sha256>`
  prints the original.
- OpenCode merges stdout and stderr. Output OpenCode already cut to its tail
  (its full text goes to a file), and results of a timeout or an abort, pass
  through unchanged.

OpenCode's own `glob` and `grep` results are laid out too, losslessly: their
common directory once, then paths grouped by directory (`glob`) or each
file's rows as `  N: text` without OpenCode's blank lines (`grep`), every path
and row kept, in OpenCode's order. Notices such as `(Results are truncated…)`
stay.

### Every tool, and a file read again

Every other tool's text is journaled as it is. For every request,
`experimental.chat.messages.transform` looks at the list OpenCode is about to
send: a `read` with the same file, range and text as an earlier one still in
that list (not pruned) goes as a one-line note pointing back to it, and the
read right after a note goes whole. OpenCode's session keeps every read
whole, so after a compaction drops the earlier read the later one is sent
whole again. Verified on OpenCode 1.19.4: a 122-line file read twice was sent
once (2,926 → 79 tokens for the repeat).

### At the end of an answer

When an answer ends and the conversation saved more than when it was last
said, a toast titled TokenWise shows a small card: a jar with as many coins as the share it saved, *saved 2,973 tokens in this conversation*, and a bar for *90% off*. The share is of the outputs TokenWise shortened only, not of the output it left alone; it is in English whatever your locale.

### Compaction (full)

Through OpenCode's compaction hooks (all `experimental.*`; verified on
1.19.4): `session.compacting` adds a paragraph to the summarizer's prompt,
`chat.messages.transform` reads the span being summarized, and
`text.complete` on the summary turns it into the checkpoint (OpenCode's
summary, your messages word for word, the catalog), which OpenCode stores
and replays. The plugin also registers the `tokenwise_recall` tool. Every
hook catches everything: an uncaught error would abort OpenCode's
compaction.

### The tokenwise skill and the startup notice

`tokenwise setup opencode` also copies the tokenwise skill into
`~/.config/opencode/skills`. Ask for it with `@tokenwise`: it shows what
TokenWise shortens and which commands are worth teaching it, and teaches it
one with you (your agent writes the rule, shows you the before and after on
your own output, and keeps it only when you say so). OpenCode has no switch
that keeps a skill from the model, so here the model can also pick it on its
own.

When a session starts, a toast says once when a learning run has finished
or when a command keeps coming back long (the text comes from `tokenwise
notice opencode`, so it needs the `tokenwise` command; without it there is
no toast). OpenCode cannot be the learner of a background run; the skill
uses another installed agent for that.

## Install

Build the bundle from a checkout (`pnpm install && pnpm build`), then copy it
into OpenCode's global plugin directory:

```sh
cp adapters/opencode/dist/index.js ~/.config/opencode/plugins/tokenwise.js
```

Or into one project's `.opencode/plugins/` to try it there only. New
sessions (and `opencode serve` instances, per directory) load it. Check
savings with `tokenwise report --host opencode` (`npm install -g @tokenwise/cli`).

Remove the file to uninstall; `TOKENWISE_DISABLE=1` turns it off for one run,
and `{"output": {"mode": "observe"}}` in `~/.tokenwise/config.json` records
what would change without changing anything.
