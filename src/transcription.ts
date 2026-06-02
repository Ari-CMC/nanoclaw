/**
 * Voice note transcription via OpenAI Whisper.
 *
 * Ported from the v1 add-voice-transcription skill but rewritten for v2's
 * WhatsApp adapter shape. The adapter calls `transcribeVoiceNote` with the
 * downloaded audio buffer and gets back the text (or a fallback placeholder
 * on error). The caller prepends `[Voice: ...]` to the inbound message
 * content so the agent sees a regular text turn.
 *
 * Credential: OPENAI_API_KEY in .env (no OneCLI vault on this install).
 */
import OpenAI from 'openai';

import { OPENAI_API_KEY } from './config.js';
import { log } from './log.js';

const TRANSCRIPTION_TIMEOUT_MS = 60_000;

let client: OpenAI | null = null;
function getClient(): OpenAI | null {
  if (!OPENAI_API_KEY) return null;
  if (!client) client = new OpenAI({ apiKey: OPENAI_API_KEY });
  return client;
}

/**
 * Transcribe an audio buffer (WhatsApp voice notes are OGG/Opus). Returns
 * the text on success or `null` on any failure; callers decide the user-
 * facing fallback string.
 */
export async function transcribeVoiceNote(buffer: Buffer, filename = 'voice.ogg'): Promise<string | null> {
  const c = getClient();
  if (!c) {
    log.warn('Voice transcription requested but OPENAI_API_KEY is not set');
    return null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TRANSCRIPTION_TIMEOUT_MS);
  try {
    // OpenAI SDK accepts File-like objects; we wrap the Buffer in a Blob
    // with a filename so the multipart upload reports the right extension
    // (Whisper sniffs by extension for OGG/Opus).
    const file = new File([new Uint8Array(buffer)], filename, { type: 'audio/ogg' });
    const start = Date.now();
    const resp = await c.audio.transcriptions.create(
      {
        file,
        model: 'whisper-1',
        response_format: 'text',
      },
      { signal: ctrl.signal },
    );
    const text = typeof resp === 'string' ? resp.trim() : String(resp).trim();
    log.info('Transcribed voice note', {
      bytes: buffer.length,
      durationMs: Date.now() - start,
      textLen: text.length,
    });
    return text || null;
  } catch (err) {
    log.warn('OpenAI transcription failed', { err });
    return null;
  } finally {
    clearTimeout(timer);
  }
}
