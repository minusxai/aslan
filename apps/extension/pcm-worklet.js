/**
 * Generic 16 kHz mono Int16 PCM downsampling AudioWorkletProcessor.
 *
 * Receives stereo/mono Float32 audio at Chrome's native AudioContext sample rate
 * (typically 44.1 kHz or 48 kHz), downsamples to 16,000 Hz mono Int16 PCM, and
 * emits ~100 ms frames (1,600 samples = 3,200 bytes) via MessagePort.
 */
class AslanPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSamples = 1600; // 100 ms at 16 kHz
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.outBuf = new Int16Array(this.frameSamples);
    this.outIdx = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    const len = ch0.length;

    let pos = this.phase;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const nextIdx = idx + 1 < len ? idx + 1 : idx;

      const s0 = ch1 ? 0.5 * (ch0[idx] + ch1[idx]) : ch0[idx];
      const s1 = ch1 ? 0.5 * (ch0[nextIdx] + ch1[nextIdx]) : ch0[nextIdx];
      const sample = s0 + (s1 - s0) * frac;

      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this.outBuf[this.outIdx++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this.outIdx >= this.frameSamples) {
        const payload = this.outBuf;
        this.port.postMessage(payload.buffer, [payload.buffer]);
        this.outBuf = new Int16Array(this.frameSamples);
        this.outIdx = 0;
      }

      pos += this.ratio;
    }

    this.phase = pos - len;
    return true;
  }
}

registerProcessor("aslan-pcm16-processor", AslanPcm16Processor);
