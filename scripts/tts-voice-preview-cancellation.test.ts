import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playTtsVoicePreview } from '../components/media/play-tts-voice-preview.ts';

const voice = { id: 'sample', label: '试听音色' };

class TestAudio extends EventTarget {
  static instances: TestAudio[] = [];
  paused = true;
  playbackRate = 1;

  constructor() {
    super();
    TestAudio.instances.push(this);
  }

  async play() {
    this.paused = false;
  }

  pause() {
    this.paused = true;
  }

  end() {
    this.dispatchEvent(new Event('ended'));
  }
}

function supplyAudio(t: import('node:test').TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { value: TestAudio, configurable: true });
  TestAudio.instances = [];
  t.after(() => {
    for (const audio of TestAudio.instances) audio.end();
    if (previous) Object.defineProperty(globalThis, 'Audio', previous);
    else Reflect.deleteProperty(globalThis, 'Audio');
  });
}

test('hiding a panel while synthesis is pending aborts the request and a late response does not play', async t => {
  supplyAudio(t);
  const response = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, 'fetch', (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(url, '/api/providers/tts/sample-provider/preview');
    assert.equal(init?.method, 'POST');
    return response.promise;
  });
  const owner = new AbortController();
  const pending = playTtsVoicePreview('sample-provider', voice, 1, owner.signal);
  assert.equal(fetch.mock.callCount(), 1);
  owner.abort();
  response.resolve(new Response(new Blob(['audio'], { type: 'audio/wav' })));
  await pending;
  assert.ok(fetch.mock.calls[0].arguments[1]?.signal?.aborted);
  assert.equal(TestAudio.instances.length, 0);
});

test('hiding one panel pauses its detached audio without affecting a newer preview', async t => {
  supplyAudio(t);
  const original = new AbortController();
  const later = new AbortController();
  await playTtsVoicePreview('sample-provider', { ...voice, previewUrl: '/voice-one.wav' }, 1.25, original.signal);
  assert.equal(TestAudio.instances[0].paused, false);
  assert.equal(TestAudio.instances[0].playbackRate, 1.25);
  await playTtsVoicePreview('sample-provider', { ...voice, previewUrl: '/voice-two.wav' }, 1, later.signal);
  assert.equal(TestAudio.instances[0].paused, true);
  original.abort();
  assert.equal(TestAudio.instances[1].paused, false);
  later.abort();
  assert.equal(TestAudio.instances[1].paused, true);
});
