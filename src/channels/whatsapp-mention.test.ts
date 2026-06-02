/**
 * Tests for WhatsApp mention-detection helpers — covers both the
 * platform-JID path (isBotMentionedInGroup) and the plain-text-name
 * path (isAssistantNameInText) used by the inbound construction site.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../container-runner.js', () => ({
  wakeContainer: vi.fn(),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const { isBotMentionedInGroup, isAssistantNameInText, computeIsMention } = await import('./whatsapp.js');

describe('isBotMentionedInGroup', () => {
  it('matches bot phone JID in extendedTextMessage mentionedJid', () => {
    const normalized = {
      extendedTextMessage: { contextInfo: { mentionedJid: ['17326198829@s.whatsapp.net'] } },
    };
    expect(isBotMentionedInGroup(normalized, '17326198829@s.whatsapp.net', undefined)).toBe(true);
  });

  it('matches bot LID', () => {
    const normalized = {
      imageMessage: { contextInfo: { mentionedJid: ['12345678@lid'] } },
    };
    expect(isBotMentionedInGroup(normalized, undefined, '12345678')).toBe(true);
  });

  it('returns false when no JIDs match', () => {
    const normalized = {
      extendedTextMessage: { contextInfo: { mentionedJid: ['9999@s.whatsapp.net'] } },
    };
    expect(isBotMentionedInGroup(normalized, '17326198829@s.whatsapp.net', undefined)).toBe(false);
  });

  it('returns false when no bot identity is known', () => {
    const normalized = {
      extendedTextMessage: { contextInfo: { mentionedJid: ['17326198829@s.whatsapp.net'] } },
    };
    expect(isBotMentionedInGroup(normalized, undefined, undefined)).toBe(false);
  });
});

describe('isAssistantNameInText', () => {
  it('matches @<name> at start of message', () => {
    expect(isAssistantNameInText('@Kop are you there?', 'Kop')).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(isAssistantNameInText('hey @kop what', 'Kop')).toBe(true);
    expect(isAssistantNameInText('hey @KOP what', 'Kop')).toBe(true);
  });

  it('matches at end of message', () => {
    expect(isAssistantNameInText('ping @Kop', 'Kop')).toBe(true);
  });

  it('does not match a substring of a longer word', () => {
    expect(isAssistantNameInText('check @koprights please', 'Kop')).toBe(false);
  });

  it('does not match without the @ prefix', () => {
    expect(isAssistantNameInText('kop what do you think', 'Kop')).toBe(false);
  });

  it('returns false on empty content or missing name', () => {
    expect(isAssistantNameInText('', 'Kop')).toBe(false);
    expect(isAssistantNameInText('@Kop hi', undefined)).toBe(false);
    expect(isAssistantNameInText('@Kop hi', '')).toBe(false);
  });

  it('escapes regex metacharacters in the assistant name', () => {
    expect(isAssistantNameInText('hey @a.b', 'a.b')).toBe(true);
    expect(isAssistantNameInText('hey @axb', 'a.b')).toBe(false);
  });
});

describe('computeIsMention', () => {
  it('returns true for DMs unconditionally', () => {
    expect(computeIsMention(false, false)).toBe(true);
    expect(computeIsMention(false, true)).toBe(true);
  });

  it('returns true for group mentions', () => {
    expect(computeIsMention(true, true)).toBe(true);
  });

  it('returns undefined (not false) for un-mentioned group messages', () => {
    expect(computeIsMention(true, false)).toBeUndefined();
  });
});
