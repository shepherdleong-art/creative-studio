import type { TtsVoice } from '@/lib/media-core/tts-voice';

let stopCurrentPreview: (() => void) | undefined;

export async function playTtsVoicePreview(
  providerId: string,
  voice: TtsVoice,
  speed: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  stopCurrentPreview?.();
  const request = new AbortController();
  let audio: HTMLAudioElement | undefined;
  let objectUrl: string | undefined;
  const stop = () => {
    if (request.signal.aborted) return;
    request.abort();
    signal?.removeEventListener('abort', stop);
    if (audio) {
      audio.removeEventListener('ended', stop);
      audio.removeEventListener('error', stop);
      audio.pause();
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (stopCurrentPreview === stop) stopCurrentPreview = undefined;
  };
  stopCurrentPreview = stop;
  signal?.addEventListener('abort', stop, { once: true });
  try {
    let url = voice.previewUrl;
    if (!url) {
      const response = await fetch(`/api/providers/tts/${encodeURIComponent(providerId)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice: voice.id, speed }),
        signal: request.signal,
      });
      if (request.signal.aborted) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 202) throw new Error('试听正在准备，请稍后再试。');
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.message || body.error || '音色试听失败');
      }
      const audioBlob = await response.blob();
      if (request.signal.aborted) return;
      url = objectUrl = URL.createObjectURL(audioBlob);
    }
    audio = new Audio(url);
    if (voice.previewUrl) audio.playbackRate = speed;
    audio.addEventListener('ended', stop, { once: true });
    audio.addEventListener('error', stop, { once: true });
    await audio.play();
  } catch (error) {
    const canceled = request.signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
    stop();
    if (!canceled) throw error;
  }
}
