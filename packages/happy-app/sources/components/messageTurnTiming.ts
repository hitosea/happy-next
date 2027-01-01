import * as React from 'react';
import { Message, UserTextMessage } from '@/sync/typesMessage';
import { foldMustKeepMessage, isAgentEventRow } from './chatListVisibility';

/**
 * One assistant turn: everything between a user prompt and the next one.
 *
 * `startedAt` is the prompt's own timestamp — not the agent's first block.
 * Blocks land whole (the CLI forwards a finished assistant message, not tokens),
 * so a single-block reply would otherwise measure as ~0s: everything that made
 * the user wait happened between the prompt and that first block.
 */
export type Turn = {
    /** The prompt that opened the turn; null when it started above the loaded window. */
    prompt: UserTextMessage | null;
    startedAt: number;
    /** Newest agent-text row of the turn: where the action bar goes. */
    lastTextId: string | null;
    /** Oldest agent row of the turn: where the turn's header goes. */
    headerId: string | null;
    /** Newest row of the turn — the best end estimate from timestamps alone. */
    lastRowAt: number;
    /** Every row of the agent's reply, oldest first — the order the walk below collects them in. */
    rows: Message[];
};

/**
 * What folding a turn's process hides, and what the folded line counts.
 *
 * The fold takes the process — the rows that led up to the agent's last step, that step included —
 * and what stands after that step is the conclusion: the agent stopped working and said what it came
 * to say, so it stays on screen whole. Two kinds of row inside the reach it may not swallow either:
 * the answer of a settled turn, which can be a row the agent wrote before its last step, and a row
 * the reader answers — a question card, or a request they have not decided yet. `hiddenIds` is that
 * set with the row under the line left out of it, because that row is not dropped: the line lives on
 * it.
 */
export type TurnProcess = {
    /**
     * Rows the list drops while this turn is folded, oldest first — never the row the line is drawn
     * on, which stays to carry it, and never a row the reader still has to answer.
     */
    hiddenIds: string[];
    /** Steps — tool calls and thinking — among the rows the fold hides, the row under the line included. */
    steps: number;
    /**
     * The newest row the fold hides, or null when it hides nothing. While the turn runs that is
     * whatever the agent is doing right now — the one thing a reader would want on the folded line,
     * since everything else about the turn is out of sight. It can be the row the line is drawn on,
     * which is all a turn has to show for itself when it opens with a step.
     */
    snapshotId: string | null;
    /**
     * The turn's answer — the one row the fold keeps besides the header, so a folded turn still says
     * what the agent concluded. Null while the turn runs, and for a turn that ends without a word of
     * its own.
     *
     * It can be the header row itself, when the turn's only text is the row it opens with. Such a row
     * carries the line and its own content at once.
     */
    answerId: string | null;
    /**
     * The row under the line is part of the conclusion, so the line leaves its content standing the
     * way it does the answer's — a settled turn that only thought before it wrote, say, opens on the
     * report itself.
     */
    headerConcludes: boolean;
    /**
     * The runs of steps inside the fold's reach, each with a line of its own, oldest first. Empty when
     * the turn's whole process is one run — then the turn's line is the only line there is, and a
     * second one standing for the same rows would just say it twice.
     */
    segments: TurnSegment[];
};

/**
 * One run of steps between two rows that are not steps: the unit a turn folds in when the reader has
 * the turn open and still wants the words the agent wrote between its steps.
 *
 * Words, a question card, a request waiting on the reader and a notice all end a run. They stay on
 * screen whatever happens to the runs around them, so a turn reads as the agent wrote it — narration,
 * a run of steps, narration — with each run one line instead of a column of tool rows.
 *
 * Like the turn's own fold, the line is drawn on the run's first row and takes that row's content:
 * `hiddenIds` is the rest of the run, and the first row is never dropped from the list.
 */
export type TurnSegment = {
    /** The run's first row: where its line is drawn. */
    startId: string;
    /** The rest of the run, oldest first. */
    hiddenIds: string[];
    /** Steps in the run — tool calls and thinking — the first row included. */
    steps: number;
    /** The run's oldest tool call, whose icon the run's line wears — its first row when it only thought. */
    firstStepId: string;
    /** The run's newest row, which is the one in flight while the run is still going. */
    snapshotId: string;
    /** The turn is still running and this run is where it has got to: nothing has followed it yet. */
    running: boolean;
};

/** What the header above a turn's first row shows. */
export type TurnHeaderStatus =
    | { state: 'running'; startedAt: number }
    | { state: 'done'; startedAt: number; completedAt: number };

export type TurnAnalysis = {
    /** Rows that carry the action bar: the last text block of each settled turn. */
    completedIds: Set<string>;
    /** The turn still in flight, if any. */
    running: { lastTextId: string | null } | null;
    /** Header status per row id, for the rows that open a turn. */
    headerById: Map<string, TurnHeaderStatus>;
    /**
     * What each turn's process hides if folded, keyed by the header row it folds onto. A running
     * turn folds like any other — to its line alone, with the newest row's snapshot on it.
     */
    foldById: Map<string, TurnProcess>;
    /**
     * The row that opens the conversation's newest turn, or null when that turn opens on no row (or
     * there is no turn). The newest turn is the only one that lays its process out in runs; every
     * older one folds to its line — see `resolveTurnFolding`. Paging only ever adds older turns, and
     * a turn keeps its header row when it settles, so this moves only when a new turn begins.
     */
    newestHeaderId: string | null;
};

/**
 * A row's header props, flat so the list rows stay referentially comparable:
 * `undefined` for a row that opens no turn, and `completedAt: null` for one whose
 * turn is still running.
 */
export function turnHeaderProps(status: TurnHeaderStatus | undefined): {
    isTurnStart: boolean;
    turnStartedAt: number | undefined;
    turnCompletedAt: number | null | undefined;
} {
    if (status === undefined) {
        return { isTurnStart: false, turnStartedAt: undefined, turnCompletedAt: undefined };
    }
    return {
        isTurnStart: true,
        turnStartedAt: status.startedAt,
        turnCompletedAt: status.state === 'running' ? null : status.completedAt,
    };
}

/**
 * Group the list into turns, oldest first.
 *
 * A turn runs from its user prompt up to (not including) the next one; rows above
 * the oldest loaded prompt belong to a turn that started before what we have, and
 * are grouped as a single leading turn.
 *
 * Claude can also start a turn with no prompt — a background task reporting in once
 * the turn that launched it has ended. The CLI stamps each of Claude's rows with the
 * turn it went out under (`meta.turn`), and a row stamped with a turn other than the
 * one before it opens a turn of its own, with no prompt. Otherwise its work would
 * join the settled turn above, and that turn's fold would take its answer.
 */
export function collectTurns(visibleMessages: Message[], includeFold: boolean): Turn[] {
    const turns: Turn[] = [];
    let current: Turn | null = null;
    // The CLI's turn of the newest stamped row so far in `current`; rows without one (the
    // CLI's notices, other agents, older CLIs) leave it as it is.
    let stampedTurn: string | undefined;

    for (let i = visibleMessages.length - 1; i >= 0; i--) {
        const msg = visibleMessages[i];
        const resumed = msg.meta?.turn !== undefined && stampedTurn !== undefined && msg.meta.turn !== stampedTurn;
        if (current === null || msg.kind === 'user-text' || resumed) {
            stampedTurn = undefined;
            current = {
                prompt: msg.kind === 'user-text' ? msg : null,
                startedAt: msg.createdAt,
                lastTextId: null,
                headerId: null,
                lastRowAt: msg.createdAt,
                rows: [],
            };
            turns.push(current);
            if (msg.kind === 'user-text') continue;
        }
        stampedTurn = msg.meta?.turn ?? stampedTurn;
        if (includeFold) current.rows.push(msg);
        // The turn's header sits above its first real agent row. Mode switches and
        // other notices don't open a turn's reply, so they don't take the slot. A title
        // change does: it is a step like any tool call, and a run of steps it opens draws
        // its line on it — which must not sit above the turn's own line.
        if (current.headerId === null && !isAgentEventRow(msg)) current.headerId = msg.id;
        if (msg.kind === 'agent-text' && !msg.isThinking) current.lastTextId = msg.id;
        current.lastRowAt = msg.createdAt;
    }

    return turns;
}

/**
 * The index of the agent's last step — the edge its runs are cut at — or the turn's last row when it
 * never took one. A row the fold may not take is not a step either — the edge never lands on one, so a
 * turn that stops on an unanswered request keeps everything back to the step before it. A request the
 * reader has answered is a step like any other, so the edge lands on it and the fold takes it.
 */
function lastStepIndex(rows: Message[]): number {
    for (let index = rows.length - 1; index >= 0; index--) {
        if (isStepRow(rows[index])) return index;
    }
    return rows.length - 1;
}

/**
 * Tool calls that only update UI bookkeeping or express reasoning rather than acting on the
 * workspace: checklist updates (`TodoWrite` — including Antigravity `update_steps` and Codex/Qoder
 * plan updates — `TaskCreate`, `TaskUpdate`), session renames (`change_title`), and reasoning tools.
 *
 * Like `thinking` rows, they still fold and count as steps, but they do not advance a settled
 * turn's conclusion boundary — so a report written right before the final checklist tick or title
 * update stays visible alongside any short closing note that follows it.
 */
const NON_WORK_TOOL_NAMES = new Set([
    'TodoWrite',
    'TaskCreate',
    'TaskUpdate',
    'update_steps',
    'update_plan',
    'change_title',
    'mcp__happy__change_title',
    'mcp:happy:change_title',
    'CodexReasoning',
    'GeminiReasoning',
    'think',
]);

/**
 * The index of the agent's last substantive tool call, where a settled turn's conclusion begins —
 * or -1 when it never made one. Thinking, title changes, and bookkeeping/reasoning tool calls
 * (`NON_WORK_TOOL_NAMES`) do not move it: they are still working-out and still fold as steps, but
 * one landing between a report and a postscript does not make the report any less of the conclusion.
 */
function lastToolCallIndex(rows: Message[]): number {
    for (let index = rows.length - 1; index >= 0; index--) {
        const row = rows[index];
        if (row.kind !== 'tool-call' || foldMustKeepMessage(row)) continue;
        if (NON_WORK_TOOL_NAMES.has(row.tool.name)) continue;
        return index;
    }
    return -1;
}

/**
 * What folding this turn would hide.
 *
 * The header row always stays: the folded line takes its place. A settled turn keeps its answer too,
 * because a folded turn should still say what the agent concluded — but a running one has no answer
 * yet, and what it does have is a step in progress. So a running turn folds to its line and nothing
 * else, and the line carries a snapshot of the newest row so the reader can still see what is being
 * done; when it settles, the turn's conclusion unfolds beneath the line.
 *
 * That conclusion is everything the agent wrote after its last substantive tool call, not merely its
 * final block. A turn ends with a report and then a postscript often enough, and the report is the
 * part worth reading: taking it would leave the folded turn saying nothing about what it did. Only
 * turns that end on a substantive tool call fall back on the answer alone — the last thing the agent
 * said is then a row above that step, and it is kept for the same reason. Thinking, title changes,
 * and bookkeeping tools (`TodoWrite`, `TaskUpdate`, etc.) are still steps wherever they fall, so the
 * fold takes them out of the conclusion too and leaves the words around them.
 *
 * Rows nothing may hide are kept either way (`foldMustKeepMessage`): a question card and a tool call
 * whose permission request is still unanswered are both things the reader answers, so hiding one
 * would hide a prompt rather than working-out — a plan proposal is kept on that count alone, and so
 * folds away with the rest once the reader has decided it — and a notice the CLI wrote (a mode
 * switch, a usage limit) is the only trace of what it reports, so it stays too. A title change is not
 * such a notice: it is a step like any tool call.
 */
function turnProcess(turn: Turn, settled: boolean): TurnProcess {
    const answerId = settled ? turn.lastTextId : null;
    const lastStep = lastStepIndex(turn.rows);
    // A turn still working has no conclusion to spare: the line stands for the whole of it.
    const reach = settled ? lastToolCallIndex(turn.rows) : turn.rows.length - 1;

    const hiddenIds: string[] = [];
    let steps = 0;
    let snapshotId: string | null = null;
    let headerConcludes = false;
    // Everything past the reach is the conclusion; only steps inside it (thoughts, bookkeeping tools) fold.
    for (let index = 0; index < turn.rows.length; index++) {
        const row = turn.rows[index];
        if (index > reach && !isStepRow(row)) {
            if (row.id === turn.headerId) headerConcludes = true;
            continue;
        }
        // The rows the fold may not swallow are the answer — the fold exists to show it — and the rows
        // the reader answers, which are no more working-out than it is. So this walk is what the fold
        // hides, and the count and the snapshot are read straight off it with the row under the line
        // included: that row's content is gone too, and the line stands in its place.
        if (foldMustKeepMessage(row) || row.id === answerId) continue;
        if (isStepRow(row)) steps++;
        // Collected oldest first, so the newest is the last one seen.
        snapshotId = row.id;
        // The row under the line is the one row of this set the list never drops: the line lives on it.
        if (row.id !== turn.headerId) hiddenIds.push(row.id);
    }
    return { hiddenIds, steps, snapshotId, answerId, headerConcludes, segments: turnSegments(turn, lastStep, !settled) };
}

/**
 * A step: a tool call the fold may take, the agent thinking, or a notice the fold may take (a title
 * change, which is a tool call the reducer turned into a notice). They are one kind of row — the agent
 * working something out rather than writing to the reader — so they fold, count and split runs alike.
 */
function isStepRow(row: Message): boolean {
    if (foldMustKeepMessage(row)) return false;
    return row.kind === 'tool-call' || row.kind === 'agent-event' || (row.kind === 'agent-text' && row.isThinking === true);
}

/**
 * The runs of steps in a turn, split wherever the agent said something or the reader has something to
 * answer.
 *
 * Runs are cut at the last step, whether the turn is still running or not: what stands after it is
 * the conclusion (or, for a turn still going, the words it has written since), and a run that
 * stretched over it would swallow rows the reader is looking at. It also means a turn's shape does
 * not change when it settles.
 *
 * A turn whose every foldable row is in one run has nothing to split, and answers with no segments:
 * that run and the turn's own fold would be the same rows under two lines.
 */
function turnSegments(turn: Turn, lastStep: number, running: boolean): TurnSegment[] {
    const segments: TurnSegment[] = [];
    let run: Message[] = [];
    let foldableRows = 0;
    const closeRun = (endIndex: number) => {
        const steps = run.length;
        if (steps > 0) {
            segments.push({
                startId: run[0].id,
                hiddenIds: run.slice(1).map((row) => row.id),
                steps,
                firstStepId: (run.find((row) => row.kind === 'tool-call') ?? run[0]).id,
                snapshotId: run[run.length - 1].id,
                running: running && endIndex === turn.rows.length - 1,
            });
        }
        run = [];
    };
    for (let index = 0; index <= lastStep; index++) {
        const row = turn.rows[index];
        if (!foldMustKeepMessage(row)) foldableRows++;
        if (isStepRow(row)) {
            run.push(row);
        } else {
            closeRun(index - 1);
        }
    }
    closeRun(lastStep);

    if (segments.length === 1 && 1 + segments[0].hiddenIds.length === foldableRows) return [];
    return segments;
}

// The CLI stamps `taskCompleted` from its own clock; a stamp far ahead of ours
// is clock skew, not a duration.
const TASK_COMPLETED_FUTURE_SLACK_MS = 5000;

function taskCompletedAsTurnEnd(
    taskCompletedAt: number | null | undefined,
    startedAt: number,
    now: number,
): number | null {
    if (taskCompletedAt == null || taskCompletedAt < startedAt) return null;
    if (taskCompletedAt > now + TASK_COMPLETED_FUTURE_SLACK_MS) return null;
    return taskCompletedAt;
}

/**
 * Which rows carry the action bar, which carry a turn header, and how long each
 * turn took.
 *
 * The newest turn counts as settled exactly when the agent is not busy
 * (`!turnInFlight`), with no latch: the bar follows the same state as the
 * composer's stop button. Older turns are bounded by a newer prompt and are
 * always settled.
 *
 * A settled turn's end, best source first: the moment this client watched it
 * settle (`turnEnds`), the CLI's `taskCompleted` stamp (newest turn only — it
 * still answers for a reply that finished before this client was open), and
 * finally the turn's own last row, which is what makes every historical reply
 * show a duration rather than only the ones we happened to be watching.
 *
 * `now` is injectable for testing.
 */
export function analyzeTurns(params: {
    visibleMessages: Message[];
    /** Whether the agent is busy — see `isSessionBusy`. */
    turnInFlight: boolean | undefined;
    /** Ends latched when this client saw a turn settle, keyed by last text row. */
    turnEnds: ReadonlyMap<string, number>;
    /** `session.agentState.taskCompleted`. */
    taskCompletedAt?: number | null;
    now?: number;
    /** Native chat has no process folding; omit its per-turn row snapshots and fold scans. */
    includeFold?: boolean;
}): TurnAnalysis {
    const {
        visibleMessages,
        turnInFlight,
        turnEnds,
        taskCompletedAt,
        now = Date.now(),
        includeFold = true,
    } = params;

    const turns = collectTurns(visibleMessages, includeFold);
    const completedIds = new Set<string>();
    const headerById = new Map<string, TurnHeaderStatus>();
    const foldById = new Map<string, TurnProcess>();
    let running: { lastTextId: string | null } | null = null;

    for (let index = 0; index < turns.length; index++) {
        const turn = turns[index];
        const isNewest = index === turns.length - 1;
        const settled = !isNewest || !turnInFlight;

        if (!settled) {
            running = { lastTextId: turn.lastTextId };
            if (turn.headerId !== null) {
                headerById.set(turn.headerId, { state: 'running', startedAt: turn.startedAt });
                if (includeFold) foldById.set(turn.headerId, turnProcess(turn, false));
            }
            continue;
        }

        const completedAt = (turn.lastTextId !== null ? turnEnds.get(turn.lastTextId) : undefined)
            ?? (isNewest ? taskCompletedAsTurnEnd(taskCompletedAt, turn.startedAt, now) : null)
            ?? turn.lastRowAt;

        if (turn.headerId !== null) {
            headerById.set(turn.headerId, { state: 'done', startedAt: turn.startedAt, completedAt });
            if (includeFold) foldById.set(turn.headerId, turnProcess(turn, true));
        }
        if (turn.lastTextId !== null) completedIds.add(turn.lastTextId);
    }

    const newestHeaderId = turns.length > 0 ? turns[turns.length - 1].headerId : null;
    return { completedIds, running, headerById, foldById, newestHeaderId };
}

/**
 * The analysis for the current render, plus the turn ends this client observed,
 * carried across renders.
 *
 * Computed during render, with the refs updated alongside it: the list
 * virtualizes on measured row heights, so a header that appeared a commit late
 * would resize rows under a running model.
 */
export function useTurnAnalysis(params: {
    visibleMessages: Message[];
    /** Whether the newest turn is still in flight — `isSessionBusy`. */
    turnInFlight: boolean | undefined;
    /** `session.agentState.taskCompleted`. */
    taskCompletedAt?: number | null;
    /** Defaults to true for the web list, which renders process folds. */
    includeFold?: boolean;
}): Pick<TurnAnalysis, 'completedIds' | 'headerById' | 'foldById' | 'newestHeaderId'> {
    const { visibleMessages, turnInFlight, taskCompletedAt, includeFold = true } = params;
    const turnEndsRef = React.useRef<Map<string, number>>(new Map());
    const runningRef = React.useRef<{ lastTextId: string | null } | null>(null);

    const analysis = React.useMemo(
        () => analyzeTurns({
            visibleMessages,
            turnInFlight,
            turnEnds: turnEndsRef.current,
            taskCompletedAt,
            includeFold,
        }),
        [visibleMessages, turnInFlight, taskCompletedAt, includeFold],
    );

    // A turn we were watching has settled: freeze the moment, so its duration is
    // the time it actually took rather than an estimate from its last row.
    const wasRunning = runningRef.current;
    const runningLastTextId = wasRunning?.lastTextId ?? null;
    if (runningLastTextId !== null
        && analysis.completedIds.has(runningLastTextId)
        && !turnEndsRef.current.has(runningLastTextId)) {
        turnEndsRef.current.set(runningLastTextId, Date.now());
    }
    // Busy again on the same row (a permission answered, a gap in the heartbeat):
    // the end frozen above was not the turn's end after all.
    const resumedLastTextId = analysis.running?.lastTextId ?? null;
    if (resumedLastTextId !== null) turnEndsRef.current.delete(resumedLastTextId);
    runningRef.current = analysis.running;

    return React.useMemo(() => ({
        completedIds: analysis.completedIds,
        headerById: analysis.headerById,
        foldById: analysis.foldById,
        newestHeaderId: analysis.newestHeaderId,
    }), [analysis]);
}
