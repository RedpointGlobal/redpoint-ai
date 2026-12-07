# LLM accuracy-evaluation integration tests

Env-gated `*.test.ts` files. Skip-by-default; run on demand against a
running stack. **Not in regular CI** — they make real LLM calls (token cost,
wall-time, non-determinism would flake CI).

## Run

```bash
# Stack must be up (bun run dev) with the seeded workspaces.
# The workspace is resolved BY NAME at suite startup — no UUID to thread in.
# Required in the environment: the root .env's RPI_INTEGRATION_API_URL,
# RPI_OAUTH_CLIENT_ID / _SECRET and RPI_PROXY_USER / _PASS (the chain pre-flight
# signs in with them) and EVAL_COUNT_RULE_NAME (below).
bun run test:accuracy-evaluation

# Optional:
ACCURACY_EVALUATION_WORKSPACE_NAME="Redpoint Interaction"  # benchmark target (default); resolved to
                                               # an id via GET /api/v1/workspaces. A missing target
                                               # THROWS (RED) — the suite never silent-skips to green.
ACCURACY_EVALUATION_THRESHOLD=0.8           # pass-rate floor (default 0.8 — at N=1, effectively 1.0)
ACCURACY_EVALUATION_API_KEY=rpai_...        # required unless server has AUTH_REQUIRED=false
ACCURACY_EVALUATION_BASE_URL=http://...     # default http://localhost:3000
ACCURACY_EVALUATION_FORCE_FAIL_ID=<id>      # probe: forces named scenario to fail

# Probe-paced quota gate (default ON; see "Probe-paced quota gate" section)
ACCURACY_EVALUATION_PROBE_PACE=TRUE         # default TRUE; set FALSE to disable
ACCURACY_EVALUATION_GATE_PCT=0.9            # default 0.9 (0.0-1.0; 1.0 = strict reset=0)

# The count scenario's fixture (required for a full run; never put it in a committed file):
EVAL_COUNT_RULE_NAME='<rule name>'          # the EXACT name of a Standard selection rule in your
                                            # tenant (long-lived, no date criterion). Its id is
                                            # resolved at startup; the scenario counts ONLY that
                                            # rule. Unset or no exact Standard match = the scenario
                                            # FAILS, naming this setting.
```

> **`bun run test` does not run this suite.** It filters per workspace package and never reaches
> `tests/integration/`, so routing accuracy is invisible to the default suite. Run
> `bun run test:accuracy-evaluation` when routing, tiers, dispatch or grounding could be affected.

**One-tier suite:** every scenario runs once (N=1). Coverage
beats stochastic statistical confidence at this gate. Humans never burst
the same query 5-10× in a minute; N>1 + a threshold gate lets one-in-five
flakes pass averaged out. Single-N catches what would otherwise be smoothed
— the fix lands at the underlying agent / SKILL.md instead.

## Retries and the run summary

At the end of each suite, every scenario that failed its first attempt runs twice
more (`tests/integration/eval-run.ts`). A scenario that fails all three is
**failing** (a regression to look at); one that passes a retry is **flaky** (noise to
watch). The scenario's own test keeps its first-attempt verdict, and the suite prints
one summary line — pass / failing / flaky / skipped — naming each one. Judging is
`tests/integration/judge.ts`, the one judge the routing eval and the opt-in
robustness eval (`tests/robustness-eval/`) share.

## What it tests

Two sibling test files, both gated by `RUN_ACCURACY_EVALUATION=1`:

- **`routing.test.ts`** — routing accuracy + consistency. Each
  scenario sends a prompt via the real chat endpoint, captures the
  workspace trace, asserts the agent dispatched to `expectedSkill`
  (via `allDispatches.includes` — accepts LLM-typo self-corrections;
  reports `firstDispatchDeviations` as a side metric). 57 RPI and 15
  Data Readiness Hub scenarios.

- **`chain.test.ts`** — name-prompted list → get-by-name chains (8
  scenarios). `beforeAll` runs a one-shot cache pre-flight per cacheKey
  and reads the first record's name from the MCP server's list tool
  (structured JSON, no LLM).
  Each scenario then prompts the agent
  with that discovered name and asserts **Path A** — dispatch + name in
  response text + a matching get-by-name / get-by-id call of that product
  (`rpi__get_<entity>_by_(name|id)`, `drh__drh_get_<entity>_by_id`) in
  `subAgentToolCalls` with the cached name in the args. Workspace-empty
  for an entity type → scenario logs SKIP (never fails).

The Path A tool-call assertion reads the `subAgentToolCalls` summary that
`createSkillRouterTool` (`packages/skills/src/router.ts`) returns.

## Volume (N=1)

| File | Scenarios | N | LLM calls |
|---|---|---|---|
| `routing.test.ts` | 72 (57 RPI + 15 DRH) | 1 | 72 |
| `chain.test.ts`   | 8 | 1 | 8 |
| Cache pre-flight (chains)  | one list call per cache key | — | 0 (MCP list tools, no LLM) |
| **Total** | **80** | — | **~80** |

Typical wall: about 10 min, depending on Azure latency.

## Probe-paced quota gate

Before each iteration, the eval probes Azure directly for live rate-limit
state (`x-ratelimit-limit-tokens`, `x-ratelimit-remaining-tokens`,
`x-ratelimit-reset-tokens`, `retry-after`) via a 1-token completion call.
If the remaining-tokens fraction is below `ACCURACY_EVALUATION_GATE_PCT`
(default 0.9), the gate sleeps until reset before letting the iteration
fire. Self-tunes per-deployment — portable across dev / staging / prod tiers
with zero edits.

**Why:** on a deployment the eval shares with other traffic, a run during
peak contention can hit sustained 429s. Probe-pace lets the eval observe
live bucket state and pace itself.

**Direct-Azure path:** the probe hits Azure directly (Path 2), not through
the RP_AI chat route. Reads `AZURE_OPENAI_RESOURCE_NAME`,
`AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_DEPLOYMENT_ID`, and
`AZURE_OPENAI_API_VERSION` (default `2024-10-01-preview`) from the
environment. Falls through cleanly (logs "probe unavailable") when any of
those is unset — non-Azure backends or test runs without Azure config
simply skip the gate.

**Cost:** ~11 tokens per probe call (~0.1% of a 10K bucket; trivially less
on larger). Each per-scenario gate logs `cap=N rem=M (P%) reset=Ss` so
operators can see live state at runtime.

**Tunables** (all env-var, all with sensible defaults):

| Env var | Default | What |
|---|---|---|
| `ACCURACY_EVALUATION_PROBE_PACE` | `TRUE` | `FALSE` disables the gate entirely |
| `ACCURACY_EVALUATION_GATE_PCT` | `0.9` | Remaining-tokens fraction required to proceed |
| `ACCURACY_EVALUATION_PROBE_FETCH_TIMEOUT_MS` | `10000` | Per-probe network timeout |
| `ACCURACY_EVALUATION_PROBE_TOTAL_CAP_MS` | `300000` (5 min) | Max total time waiting at the gate; beyond, log and proceed |
| `ACCURACY_EVALUATION_PROBE_SLEEP_MARGIN_S` | `2` | Seconds added past reset window before re-probing |
| `ACCURACY_EVALUATION_PROBE_SLEEP_CAP_MS` | `60000` | Per-sleep cap so a stuck reset header doesn't park us forever |

## Timeout policy

Flat 1h runaway safety net per test (`TEST_TIMEOUT_MS = 60 * 60 * 1000`).
NOT a gate — work is already bounded by:

- `skill.maxSteps` (declared in each SKILL.md frontmatter)
- Each LLM call's Azure client timeout
- Sub-agent `maxRetries: 2` retry-after waits

The 1h cap catches only genuinely hung work that the natural bounds didn't
catch.

Per-iteration error trap in `runN`'s `failFactory` keeps one timeout or
provider 429-after-retries from killing remaining iterations.

## Scope

This framework owns **agent-layer** measurement — dispatch correctness,
response shape, routing stability across LLM stochasticity, and chain
plumbing via sub-agent tool-call inspection. Endpoint correctness (list /
get-by-id / chained tool flows at the API layer) is covered by the RPI MCP
integration suite on the RPI MCP server's line (`packages/mcp-rpi/src/__tests__/integration/`) and stays
there; we don't duplicate it.

## Scenario design discipline

Scenarios must target tools whose **required params can be satisfied from
the generic prompt** (no required entity-specific IDs), OR must
pre-discover required IDs via cache pre-flight before the prompt fires.
Tools requiring IDs the prompt doesn't provide will fail by design — not
because the agent regressed, but because the agent correctly refuses to
fabricate.

For chain tests, pattern is: cache pre-flight discovers `{name}` through
the MCP server's list tool (no agent/LLM), the prompt uses the discovered
name, and the assertion verifies the agent passed it through to a
`get_<entity>_by_*` call (via `subAgentToolCalls`).
