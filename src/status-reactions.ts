/**
 * Host-side automatic status reactions (v2 port of v1 src/status-tracker.ts).
 *
 * Forward-only emoji state machine stamped on the user's inbound message as the
 * bot processes it: 👀 arrived → 🔄 working → ✅ done / ❌ failed. Driven entirely
 * host-side — the router fires `arrived`, the delivery poll reads `processing_ack`
 * for working/done/failed, the host-sweep fires `failed` on a reaped crash.
 *
 * Keyed by the NAMESPACED messages_in id (`<rawId>:<agentGroupId>`), which the
 * router and the processing_ack rows share. The reaction TARGET stores the raw
 * platform message id captured at `arrived`, since that is what the platform
 * reaction API needs.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { log } from './log.js';

const ARRIVED_EMOJI = '\u{1F440}'; // 👀
const WORKING_EMOJI = '\u{1F504}'; // 🔄
const DONE_EMOJI = '\u{2705}'; // ✅
const FAILED_EMOJI = '\u{274C}'; // ❌

// Ranks: a transition sends only if strictly greater than the current rank.
const RANK_ARRIVED = 0;
const RANK_WORKING = 1;
const RANK_TERMINAL = 2;

const CLEANUP_DELAY_MS = 5000;
const REACTION_MAX_RETRIES = 3;
const MAX_TRACKED_PER_PLATFORM = 20;

/** Everything needed to send a reaction to the originating message. */
export interface ReactTarget {
  channelType: string;
  platformId: string; // chat jid (remoteJid)
  rawMessageId: string; // raw platform message id (e.g. Baileys key.id)
  fromMe: boolean;
  participant?: string; // group sender jid, when known
}

export interface StatusTrackerDeps {
  sendReaction: (target: ReactTarget, emoji: string) => Promise<void>;
  /** Override the persistence directory (defaults to DATA_DIR). */
  persistDir?: string;
  /** Test seams — default to production values. */
  minTransitionDelayMs?: number;
  reactionBaseDelayMs?: number;
}

interface PersistedEntry {
  trackingId: string;
  target: ReactTarget;
  rank: number;
  terminal: 'done' | 'failed' | null;
  trackedAt: number;
}

interface Tracked extends PersistedEntry {
  sendChain: Promise<void>;
}

export class StatusTracker {
  private tracked = new Map<string, Tracked>();
  private deps: StatusTrackerDeps;
  private persistPath: string;
  private minTransitionDelayMs: number;
  private reactionBaseDelayMs: number;
  private shuttingDown = false;

  constructor(deps: StatusTrackerDeps) {
    this.deps = deps;
    const dir = deps.persistDir ?? DATA_DIR;
    this.persistPath = path.join(dir, 'status-reactions.json');
    this.minTransitionDelayMs = deps.minTransitionDelayMs ?? 800;
    this.reactionBaseDelayMs = deps.reactionBaseDelayMs ?? 2000;
  }

  markArrived(trackingId: string, target: ReactTarget): boolean {
    if (this.tracked.has(trackingId)) return false;

    let nonTerminal = 0;
    for (const e of this.tracked.values()) {
      if (e.target.platformId === target.platformId && e.terminal === null) nonTerminal++;
    }
    if (nonTerminal >= MAX_TRACKED_PER_PLATFORM) {
      log.warn('Status reaction per-chat cap reached, skipping', {
        platformId: target.platformId,
        trackingId,
      });
      return false;
    }

    const entry: Tracked = {
      trackingId,
      target,
      rank: RANK_ARRIVED,
      terminal: null,
      trackedAt: Date.now(),
      sendChain: Promise.resolve(),
    };
    this.tracked.set(trackingId, entry);
    this.enqueue(entry, ARRIVED_EMOJI);
    this.persist();
    return true;
  }

  markWorking(trackingId: string): boolean {
    return this.advance(trackingId, RANK_WORKING, WORKING_EMOJI);
  }

  markDone(trackingId: string): boolean {
    return this.terminate(trackingId, 'done', DONE_EMOJI);
  }

  markFailed(trackingId: string): boolean {
    return this.terminate(trackingId, 'failed', FAILED_EMOJI);
  }

  private advance(trackingId: string, newRank: number, emoji: string): boolean {
    const e = this.tracked.get(trackingId);
    if (!e || e.terminal !== null || newRank <= e.rank) return false;
    e.rank = newRank;
    this.enqueue(e, emoji);
    this.persist();
    return true;
  }

  private terminate(trackingId: string, terminal: 'done' | 'failed', emoji: string): boolean {
    const e = this.tracked.get(trackingId);
    if (!e || e.terminal !== null) return false;
    e.rank = RANK_TERMINAL;
    e.terminal = terminal;
    this.enqueue(e, emoji);
    this.persist();
    this.scheduleCleanup(trackingId);
    return true;
  }

  private enqueue(entry: Tracked, emoji: string): void {
    entry.sendChain = entry.sendChain.then(async () => {
      for (let attempt = 1; attempt <= REACTION_MAX_RETRIES; attempt++) {
        try {
          await this.deps.sendReaction(entry.target, emoji);
          if (this.minTransitionDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.minTransitionDelayMs));
          }
          return;
        } catch (err) {
          if (attempt === REACTION_MAX_RETRIES || this.shuttingDown) {
            log.warn('Status reaction send failed, giving up', {
              trackingId: entry.trackingId,
              emoji,
              attempt,
              err,
            });
            return;
          }
          const delay = this.reactionBaseDelayMs * Math.pow(2, attempt - 1);
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        }
      }
    });
  }

  private scheduleCleanup(trackingId: string): void {
    setTimeout(() => {
      this.tracked.delete(trackingId);
      this.persist();
    }, CLEANUP_DELAY_MS);
  }

  /** Wait for all queued reaction sends to settle. */
  async flush(): Promise<void> {
    await Promise.allSettled(Array.from(this.tracked.values()).map((e) => e.sendChain));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.flush();
  }

  /** Startup: any persisted non-terminal entry was interrupted → stamp ❌. */
  async recover(): Promise<void> {
    let entries: PersistedEntry[] = [];
    try {
      if (fs.existsSync(this.persistPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
        if (Array.isArray(parsed)) entries = parsed;
      }
    } catch (err) {
      log.warn('Failed to read status-reactions persistence', { err });
      return;
    }
    this.clearPersistence();

    for (const e of entries) {
      if (e.terminal !== null) continue;
      const entry: Tracked = { ...e, sendChain: Promise.resolve() };
      this.tracked.set(e.trackingId, entry);
      this.terminate(e.trackingId, 'failed', FAILED_EMOJI);
    }
    await this.flush();
    log.info('Status reactions recovery complete', {
      recovered: entries.filter((e) => e.terminal === null).length,
    });
  }

  private persist(): void {
    try {
      const out: PersistedEntry[] = Array.from(this.tracked.values()).map((e) => ({
        trackingId: e.trackingId,
        target: e.target,
        rank: e.rank,
        terminal: e.terminal,
        trackedAt: e.trackedAt,
      }));
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(out));
    } catch (err) {
      log.warn('Failed to persist status-reactions', { err });
    }
  }

  private clearPersistence(): void {
    try {
      fs.writeFileSync(this.persistPath, '[]');
    } catch {
      // ignore
    }
  }
}

// ----- module singleton -----
let singleton: StatusTracker | null = null;
export function setStatusTracker(t: StatusTracker | null): void {
  singleton = t;
}
export function getStatusTracker(): StatusTracker | null {
  return singleton;
}
