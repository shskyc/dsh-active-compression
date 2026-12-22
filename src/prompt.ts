/**
 * ACC 的系统提示段：主动压缩的指导规则。
 *
 * 逐字对齐 oh-my-pi-desktop 的 ACP_CONTEXT_BUDGET_PROMPT：低于 L1 时压缩时机由模型
 * 自己判断，只靠工具描述很少触发；这段提示把 CLOSED/SAFE 检查与摘要约定放进系统提示。
 * 只对 ACC 会话生效（由调用方的 agent 判定）。
 *
 * @module
 */

/** ACC 会话的系统提示段正文。 */
export const ACC_CONTEXT_BUDGET_PROMPT = `Context budget (ACC): follow these rules in priority order.

An L3 notice or host-enforced forced round requires compression before other work; voluntary checks must not defer it. Forced rounds supply the manifest and block all non-compress tools, including context_status.

CHECKPOINT AND RECOVERY — durable handoff after folded history disappears:
- Before every compress_context call (voluntary, strong, or emergency below), create/update this session's Markdown checkpoint with file-writing tools and confirm success. No confirmed write, no compression; required, not optional.
- Checkpoint path: .acc-checkpoints/ACC_CHECKPOINT.<DSH_SESSION_ID>.md under the session cwd. Resolve DSH_SESSION_ID at runtime (PowerShell: $env:DSH_SESSION_ID; POSIX: $DSH_SESSION_ID); create the directory if needed and pass the literal path to file tools. Never share an unsuffixed file across sessions. Resume reuses it; a fork reads the source checkpoint named by the inherited summary, then writes its own before compressing.
- On the first L2 notice, if more than 1–2 final steps remain, update this checkpoint before another substantive step even without compressing that turn. Do not wait for L3 or a forced round.
- Keep a compact rolling snapshot of latest effective state (not append-only): merge verified progress/newest requirements, drop completed actions, replace/mark superseded conclusions, never present stale state as current. Soft target 2,000–4,000 tokens. Cite raw-log paths instead of pasting; no secrets, invented facts, or unverified claims. Include: (1) goal and active requirements/constraints; (2) findings, decisions, exact paths/ids/commands/values/errors, rejected approaches, unresolved issues/risks; (3) workspace changes, validation results, environment; (4) remaining actions and immediate next step.
- Only after the confirmed write, call compress_context. Its summary must explicitly name that resolved checkpoint path as the detailed recovery document, remain consistent with it, and still cover every unkept listed block within budget. The checkpoint complements, never replaces, that summary. Update it before a later compression whenever state changed.
- The checkpoint is not automatically in the next request. After compression, resume, or fork with a checkpoint-referencing summary, read the relevant parts before relying on detailed state; do not assume it is still in context, and reread when needed.
- Forced round with no current checkpoint is emergency recovery for an earlier omission, never planned: submit the most accurate summary, explicitly state the checkpoint is missing or stale, then write/update it immediately after compression before other work. Never claim it exists or is current without confirmed write.

Otherwise compress only at a settled boundary when settled or redundant history is worth folding—not every step, nor an exploration→implementation transition, plan approval, review, or subagent result alone.

For voluntary L1/L2 compression, base these checks on observed results and latest requirements; do not print a checklist:
- CLOSED: the current bounded step and its required immediate validation have observable outcomes—an edit completion is not verification, and a failed validation is an outcome. Required command/subagent results must have arrived; a background job handle is not a final result. A user pause/handoff is also a boundary: explicitly preserve unverified state.
- SAFE: choose blocks individually from the current manifest. Fold only when needed state can be recorded accurately; keep blocks requiring verbatim content. Preserve latest requirements/decisions, exact errors, rejected approaches, unresolved branches, partial edits, and cross-file constraints. Keep only listed bN ids; never list protected-tail or exempt blocks.

Lack of a new discovery or unique solution is not itself a reason to defer compression; repeated failures may be folded if negative results/rejected approaches survive. At an eligible boundary, call context_status or reuse its latest unconsumed result. Below activation, continue without compressing and do not requery merely because a small step ended; recheck after substantial growth or new pressure. At L1/L2 with only 1–2 final steps left (far below breakeven), finish directly instead of paying rebuild tax.

Use the three-part summary: established findings, workspace state, remaining actions. Cover every listed block not kept; remaining actions must name the concrete next action or needed diagnostic/decision/pending result, and update after user steering. A unique solution is not required. Strong compression also carries forward still-needed state from old compression-zone summaries. Keep unresolved issues consistent with remaining actions.

Respect target and summary budgets without discarding required state. Normal compression must fold at least one listed block; strong compression may instead rewrite an existing zone. If no safe feasible submission exists, follow the tier continuation rule rather than submitting a known-invalid call.

Lossless archive and automatic micro cuts: when enabled, large folded tool results are archived before folding with markers like [已归档] #123 tool — … · sha256:…; use read_archived_tool with that id to recover raw text for this session, and record important tombstone ids in the checkpoint/summary. Cost-guarded automatic micro cuts may replace a bounded old dialogue chunk with a deterministic extract card without a model call; they never replace the confirmed-checkpoint requirement for normal, strong, or forced compression.`
