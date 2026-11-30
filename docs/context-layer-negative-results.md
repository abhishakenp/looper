# Context layer: what was removed and why

Status of every pixel-context feature after measurement. A feature stays only if it
showed a major, measured benefit. Anything else is removed and recorded here so it is
not rebuilt by mistake.

Measurement setup (all runs): pinned copy of `iris-mama` at `b681c9e`, `git checkout` and
`git clean` before each run, `claude -p --model haiku --max-budget-usd 1.00`,
`--permission-mode bypassPermissions`, guards on (`kill`, `pkill`, `gh pr merge|create`,
`git push` disallowed). Tool calls = unique `tool_use` IDs in the stream-json output.

## Removed

### 1. Live machine state (`pixel live`, injector `[PIXEL:LIVE]` section)
- Commits: `6e7ceff` (plugin), `27b724a` (injector, data mode), `1076ac8` (hint mode), removed in `284d509` and by the plugin removal below.
- Prompt: p2 ("duplicate thing … free up resources").
- Result, tool calls per rep:
  - data block: 3 / 5 / 8
  - hint line naming `pixel live`: 7 / 4 / 4, then 6 / 5 / 7
  - brief only (v2): 5
  - brief off (v2): 3
- The model kept running its own `ps`/`grep`. It did not use the block.
- Why removed: no reduction in any mode. The hint mode did not beat brief-only either.

### 2. `pixel live` plugin (`tools/pixel-live.ts`)
- Removed with the injector section above. Symlink `~/.local/bin/pixel-live` deleted.
- Why removed: same measurement; no measured benefit.

### 3. Past-conversation memory (`pixel recall context`, injector `[PIXEL:MEMORY]` section)
- Commit: `d9a4eb7` (added), removed in the commit that ships this document.
- Measurement, p2, memory on, live off, 3 reps: 9 / 11 / 10 tool calls, cost $0.583 / $0.557 / $0.040.
- Same prompt, brief only (memory removed, same injector otherwise), 3 reps: 8 / 9 / 4 tool calls, cost $0.022 / $0.022 / $0.014. Mean 7.
- Earlier brief-only (v2, one rep): 5 tool calls. Brief off (v2, one rep): 3.
- Reading: memory-on mean 10 vs brief-only mean 7 is within the rep-to-rep spread (4 to 11). **No benefit shown; a harm is not shown either.** The earlier claim that memory made things worse was too strong.
- Why removed: no measured benefit on the one prompt tested. The corpus also included this project's own measurement sessions, which were not filtered.
- If it is revisited: measure on at least 5 prompts with n ≥ 5 per arm, memory on vs off, on the pinned copy, before any default change.

## Kept, with the evidence each one has

| Feature | Evidence | Status |
|---|---|---|
| Brief (`pixel looper-hook` → `pixel brief`) | v2, repo-knowledge prompts: p1 2→0, p8 1→0, p9 3→0 tool calls; p6 15→0 (answered without acting) | Kept. Measured benefit on repo-knowledge prompts. Did not help on live-machine state (p2), execution/validation (p5), tool discovery (p3). |
| Per-turn block reuse (tool-result rounds) | Brief reached 1 of 17 requests before the fix, 13 of 13 after | Kept. Required for the brief to apply at all. |
| Each section fails alone (fail-soft) | Fail-open from one pixel error dropped the whole block (1 of 3 reps) | Kept. Bug fix, not a feature. |
| Spans (`find-symbol`/`pack-context`/`search-content`) | Not measured in isolation. Part of the brief arm above. | **UNMEASURED.** Kept as part of the shipped block. |
| Retrieval (`search-meaning`, `search-history`, `git status`) | Ablation, 6 prompts, n=1 per cell. Retrieval on / off tool calls: p1 0/0, p2 5/8, p5 3/17, p6 4/19, p8 0/0, p9 3/2. Totals 15 vs 46. Same config varied a lot between batches (p5 16 in v2, 3 now; p6 0 in v2, 4 now). | **Kept, not proven.** Direction favours retrieval on p5/p6, but n=1 with swings of this size is not a measured benefit. Next test: n≥5 per arm on p5, p6, p2. |
| `pixel-affected` plugin (test/typecheck selection) | Validated for correctness against the bundler on 3 looper changes. No LLM tool-call measurement. | **UNMEASURED for the model.** Kept as a deterministic tool; not wired into the injector. |

## Operational facts at removal time
- The live `~/.looper/config.json` has `pixel-brief-inject` set to `enabled: false`. The injector was not active in normal sessions; all measurements used a per-run `LOOPER_CONFIG` override.
- `pixel-toolbelt.ts` (references `recall context`) is not in the extensions list and is inactive.

## Defaults (set 2026-11-30)
- Brief injector: always on. The `enabled` flag and every other config knob are removed; timeouts, ack text and role are constants. The global `~/.looper/config.json` entry was removed (backup: `config.json.bak-pre-brief-default`).
- Memory and live state: removed (above).
- Retrieval and spans: kept; see the table for what is and isn't proven.

## Rules for next time
1. A feature needs a measured, repeated benefit before it ships, and it needs a default-off config until then.
2. Measure on the pinned copy with the same prompts, same guards, n ≥ 5 per arm.
3. A feature with no measured benefit is removed, not left behind a flag. Record it here.
