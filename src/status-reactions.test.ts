import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StatusTracker, type ReactTarget } from './status-reactions.js';

function target(over: Partial<ReactTarget> = {}): ReactTarget {
  return {
    channelType: 'whatsapp',
    platformId: '123@s.whatsapp.net',
    rawMessageId: 'WAMSG1',
    fromMe: false,
    ...over,
  };
}

describe('StatusTracker', () => {
  let dir: string;
  let sent: Array<{ target: ReactTarget; emoji: string }>;
  let tracker: StatusTracker;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusreact-'));
    sent = [];
    tracker = new StatusTracker({
      persistDir: dir,
      sendReaction: async (t, emoji) => {
        sent.push({ target: t, emoji });
      },
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sends 👀 on arrived', async () => {
    tracker.markArrived('m1:ag', target());
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀']);
    expect(sent[0].target.rawMessageId).toBe('WAMSG1');
  });

  it('advances 👀 → 🔄 → ✅ in order', async () => {
    tracker.markArrived('m1:ag', target());
    tracker.markWorking('m1:ag');
    tracker.markDone('m1:ag');
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀', '🔄', '✅']);
  });

  it('is forward-only: a late markWorking after done does nothing', async () => {
    tracker.markArrived('m1:ag', target());
    tracker.markDone('m1:ag');
    expect(tracker.markWorking('m1:ag')).toBe(false);
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀', '✅']);
  });

  it('first terminal wins: done then failed keeps ✅', async () => {
    tracker.markArrived('m1:ag', target());
    expect(tracker.markDone('m1:ag')).toBe(true);
    expect(tracker.markFailed('m1:ag')).toBe(false);
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀', '✅']);
  });

  it('markWorking on an unknown id is a no-op', () => {
    expect(tracker.markWorking('ghost:ag')).toBe(false);
  });

  it('enforces the per-platformId cap', async () => {
    for (let i = 0; i < 20; i++) {
      expect(tracker.markArrived(`m${i}:ag`, target({ rawMessageId: `W${i}` }))).toBe(true);
    }
    expect(tracker.markArrived('m20:ag', target({ rawMessageId: 'W20' }))).toBe(false);
    expect(tracker.markArrived('o0:ag', target({ platformId: 'other@s.whatsapp.net', rawMessageId: 'O0' }))).toBe(true);
    await tracker.flush();
  });

  it('persists and recovers in-flight entries as failed', async () => {
    tracker.markArrived('m1:ag', target());
    tracker.markWorking('m1:ag');
    await tracker.flush();

    const sent2: Array<{ target: ReactTarget; emoji: string }> = [];
    const t2 = new StatusTracker({
      persistDir: dir,
      sendReaction: async (t, emoji) => {
        sent2.push({ target: t, emoji });
      },
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
    });
    await t2.recover();
    expect(sent2.map((s) => s.emoji)).toEqual(['❌']);
    expect(sent2[0].target.rawMessageId).toBe('WAMSG1');
  });

  it('retries a failing send and succeeds without double-sending', async () => {
    let calls = 0;
    const t = new StatusTracker({
      persistDir: dir,
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
      sendReaction: async () => {
        calls++;
        if (calls === 1) throw new Error('transient');
      },
    });
    t.markArrived('m1:ag', target());
    await t.flush();
    expect(calls).toBe(2); // first throws, second succeeds, no third
  });

  it('swallows a send that fails all retries (flush resolves, no throw)', async () => {
    const t = new StatusTracker({
      persistDir: dir,
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
      sendReaction: async () => {
        throw new Error('always fails');
      },
    });
    t.markArrived('m1:ag', target());
    await expect(t.flush()).resolves.toBeUndefined();
  });
});
