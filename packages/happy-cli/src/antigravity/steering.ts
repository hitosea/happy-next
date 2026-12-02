/**
 * Queued messages steered into Antigravity's running turn ("插话").
 *
 * `agy acp` accepts a concurrent `session/prompt` while a turn is running without cancelling
 * active tool calls: it appends the new user message to the conversation, immediately resolves
 * the previous `session/prompt` with `end_turn` (handing turn ownership over to the new request),
 * incorporates the steered message on the next model step, and resolves the latest request once
 * the turn finishes.
 *
 * The predecessor prompt resolving confirms the handoff immediately (typically within milliseconds)
 * so the steered message can be reported `read` right before the agent's subsequent output. If the
 * main prompt had already finished just before a steer arrived, `agy` runs the steer as an immediate
 * continuation; watching the transcript catches `USER_INPUT` before the reply streams out, and the
 * steer request settling acts as the final fallback.
 */

import { userPromptText } from 'happy-wire';
import { logger } from '@/ui/logger';
import {
  antigravityUserInputText,
  readAntigravityTranscript,
  type AntigravityTranscriptStep,
} from '@/antigravity/transcript';

type SteerEntry = {
  pendingId: string;
  text: string;
  settled: boolean;
  reported: boolean;
  request: Promise<void>;
};

const TRANSCRIPT_POLL_MS = 200;

export class AntigravitySteering {
  private steers: SteerEntry[] = [];
  private baselineStep: number | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private readonly readTranscript: (sessionId: string) => Promise<AntigravityTranscriptStep[]>;

  constructor(private readonly opts: {
    sessionId: () => string | null;
    report: (pendingId: string, outcome: 'read' | 'dropped') => void;
    cancelled: () => boolean;
    /** Injectable transcript reader for unit tests. */
    readTranscript?: (sessionId: string) => Promise<AntigravityTranscriptStep[]>;
  }) {
    this.readTranscript = opts.readTranscript ?? ((id) => readAntigravityTranscript(id));
  }

  /** Attaches the turn's primary `session/prompt` promise so its early handoff confirms the first steer. */
  beginTurn(mainPrompt: Promise<void>): void {
    this.baselineStep = null;
    mainPrompt.then(
      () => {
        this.confirmFirstUnreadOnHandoff();
      },
      () => {
        // Primary prompt failure is handled by the caller.
      },
    );
  }

  /** Sends a steered message through `send` (`steerPrompt`) and tracks its handoff and completion. */
  async add(pendingId: string, text: string, send: () => Promise<void>): Promise<void> {
    if (this.baselineStep === null) {
      this.baselineStep = await this.readCurrentLastStep();
    }

    const entry: SteerEntry = {
      pendingId,
      text: (userPromptText(text) ?? '').trim(),
      settled: false,
      reported: false,
      request: Promise.resolve(),
    };
    const index = this.steers.length;
    this.steers.push(entry);

    let request: Promise<void>;
    try {
      request = send();
    } catch (error) {
      logger.debug('[Antigravity] Steered prompt threw synchronously', error);
      entry.settled = true;
      this.report(entry, 'dropped');
      return;
    }

    entry.request = request.then(
      () => {
        entry.settled = true;
        if (!entry.reported) {
          this.report(entry, this.opts.cancelled() ? 'dropped' : 'read');
        }
        // If another steer already arrived behind this one, `agy acp` just resolved this request
        // to hand turn ownership to the next steer.
        const next = this.steers[index + 1];
        if (next && !next.reported && !next.settled && !this.opts.cancelled()) {
          this.report(next, 'read');
        }
        this.maybeStopPolling();
      },
      (error) => {
        logger.debug('[Antigravity] Steered prompt failed', error);
        entry.settled = true;
        if (!entry.reported) {
          this.report(entry, 'dropped');
        }
        this.maybeStopPolling();
      },
    );

    // Only poll transcript as backup when the predecessor had already settled before this steer
    // arrived (or if handoff confirmation somehow lags).
    if (!entry.reported) {
      this.ensurePolling();
    }
  }

  /**
   * Waits for every steered `session/prompt` (including any added while waiting) to settle so
   * the turn stays open until `agy acp` completes the final steered request.
   */
  async settle(): Promise<void> {
    while (true) {
      const pending = this.steers.filter((entry) => !entry.settled);
      if (pending.length === 0) break;
      await Promise.all(pending.map((entry) => entry.request));
    }
    this.stopPolling();
    await this.polling;
    for (const entry of this.steers) {
      if (!entry.reported) {
        this.report(entry, 'dropped');
      }
    }
    this.steers = [];
    this.baselineStep = null;
  }

  private confirmFirstUnreadOnHandoff(): void {
    if (this.opts.cancelled()) return;
    const first = this.steers[0];
    if (first && !first.reported && !first.settled) {
      this.report(first, 'read');
      this.maybeStopPolling();
    }
  }

  private report(entry: SteerEntry, outcome: 'read' | 'dropped'): void {
    if (entry.reported) return;
    entry.reported = true;
    this.opts.report(entry.pendingId, outcome);
  }

  private async readCurrentLastStep(): Promise<number> {
    const sessionId = this.opts.sessionId();
    if (!sessionId) return -1;
    try {
      const steps = await this.readTranscript(sessionId);
      return steps.reduce((max, step) => Math.max(max, step.step_index), -1);
    } catch {
      return -1;
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => void this.pollTranscript(), TRANSCRIPT_POLL_MS);
    this.pollTimer.unref?.();
  }

  private maybeStopPolling(): void {
    if (!this.steers.some((entry) => !entry.reported)) {
      this.stopPolling();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private pollTranscript(): Promise<void> {
    this.polling ??= this.checkTranscript()
      .catch((error) => logger.debug('[Antigravity] Transcript steer poll failed', error))
      .finally(() => {
        this.polling = null;
      });
    return this.polling;
  }

  private async checkTranscript(): Promise<void> {
    if (this.opts.cancelled()) return;
    const sessionId = this.opts.sessionId();
    if (!sessionId || this.baselineStep === null) return;
    const unread = this.steers.filter((entry) => !entry.reported);
    if (unread.length === 0) {
      this.stopPolling();
      return;
    }
    const steps = await this.readTranscript(sessionId);
    let maxStep = this.baselineStep;
    for (const step of steps) {
      if (step.step_index <= this.baselineStep) continue;
      maxStep = Math.max(maxStep, step.step_index);
      const text = antigravityUserInputText(step)?.trim();
      if (!text) continue;
      const match = this.steers.find((entry) => !entry.reported && entry.text === text);
      if (match) {
        this.report(match, 'read');
      }
    }
    this.baselineStep = maxStep;
    this.maybeStopPolling();
  }
}
