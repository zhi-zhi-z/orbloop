# Group protocol contract (P0 adversarial baseline)

Baseline commit: `43fac16` (pre-P0). Scope: **core-only** multi-instance group messaging; desktop UI is out of scope.

This file is the expected-behaviour contract used by the P0 adversarial tests. If a test needs behaviour different from this table, change this contract and the code together first — do not silently encode a different rule in a test.

## 1. Message kinds

| Kind | Wakes an idle recipient? | Auto-receipt on wake? | Notes |
|---|---|---|---|
| `task` | yes | yes | default for legacy messages without `kind` |
| `question` | yes | yes | `send_message(kind="question")`; distinct from the blocking `ask` tool |
| `result` | yes | **no for member/unaffiliated; lead replies `status`** | loop-guard target |
| `status` | no | n/a | visible as labeled background; never wakes on its own |
| `chat` | no | n/a | marked read, dropped before prompt |
| `ask` (`type=ask`) | no (handled by Responder) | n/a | excluded from autonomy notes |
| `reply` (`type=reply`) | no (consumed by `awaitReply`) | n/a | excluded from autonomy notes |

## 2. Wake × auto-receipt matrix (P0)

`role` is the woken agent's group role; "peers" are the senders of the waking notes (deduped by session id).

| Role | Waking peers | Auto-reply | CC lead | Expected reply |
|---|---|---|---|---|
| lead | any `task`/`question`/`result` | `status` to each peer | no | non-waking status |
| member | peer `result` only | none | no | nothing |
| member | peer `task`/`question` only (lead not a peer) | `result` to peer(s) | yes (`result`) | peer result + lead CC |
| member | lead `task`/`question` | `result` to lead | no (lead already peer) | lead result, one message |
| member | lead + peer(s), mixed kinds | `result` to task/question peers and lead | no (lead in peers) | result to task peers + lead; result-only peers get nothing |
| member | peer `result` + another peer `task` | `result` to task peer only | yes (lead not in reply peers) | task peer result + lead CC; result sender silent |
| ungrouped (role null) | result only | none | no | nothing |
| ungrouped (role null) | task/question | `result` | no | result to peer |
| any | self-sent note | no reply to self | no | ignored |

Additional rules:

- A member woken by a result **still runs its turn** (it may need to process the result). The guard only suppresses the automatic ACK. The turn is counted in the group turn/token ledger.
- A member may still manually call `send_message`; the guard is not a sandbox. Manual cross-member chains remain capped by cooldown/turn/token budgets (full trace depth is not implemented).
- A lead's auto-reply is always `status` (non-waking), which ends that branch.
- CC lead only happens when the member actually auto-replies (not for result-only wakes).

## 3. Ask budget and dedupe

- Exact `target + question` (trimmed; question first 500 chars) is suppressed for 2 minutes. A suppressed duplicate returns success `duplicate not sent` and **does not count** toward the budget.
- Per `queryLoop` turn (reset at loop start for both user and autonomous turns):
  - at most **4** sent asks total;
  - at most **2** sent asks per target;
  - over-limit returns `success:false` with an error; nothing is sent.
- Only **successfully sent** asks count toward the budget and start the dedupe window. A failed `sendAsk` does not consume budget and can be retried immediately (P0 fix).
- The blocking wait remains up to 120s; per-turn cap prevents long ask chains from one turn.
- Ask budget is per-turn, not per causal trace; full thread-depth/fanout limits are out of scope.

## 4. Propagation / termination guarantee

Under the P0 contract, the standard 3-member choreography terminates:

```
lead task + B task -> A auto result (to lead + B)
B woken by A result -> no auto-ACK (turn only; no send)
lead woken by A result -> auto status to A (non-waking)
A's only unread is status -> loop stops
```

3-member soak asserts exactly 3 LLM turns/cycle, zero drain turns, matching ledger, and only A's unread status remains.

## 5. Test layers

| Layer | File | What it proves |
|---|---|---|
| Pure helpers | `tests2/group-protocol.test.ts`, `tests2/ask-dedupe.test.ts` | reply kind, CC decision, auto-reply eligibility, ask budget math |
| queryLoop + manual pending peers | `tests2/group-loop-guards.test.ts`, `tests2/p2-group-integration.test.ts` | auto-receipt matrix, ask tool integration/reset, failure retry |
| Real inbox -> `autonomyTick` -> runner -> queryLoop | `tests2/group-autonomy-wake.test.ts` | wake/kind/CC/legacy path including note selection |
| Long deterministic soak | `tests2/soak-groups.ts` | 3-member cycles, no ping-pong/drain, ledger/prune |
| 3-member soak | `tests2/soak-groups.ts` + CI/nightly | end-to-end loop termination |
| Mutation check (manual, not committed) | — | removing the member-result guard or ask cap must make P0 tests red |

## 6. Explicit non-goals / residuals

- Full thread depth (`traceId` / `parentId` / `depth` + trace-level turn/token/fanout budgets) is not implemented.
- Member↔member `task`/`question` chains and manual `send_message` chains can still continue at model discretion; cooldown + per-turn ask cap + rolling-hour group budget bound the cost.
- Desktop folding UI is not connected.
- Transcript truncation boundary adversarial tests and session GC destructive-path tests are P1, not P0 (tracked separately).
