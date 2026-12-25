// Inputs are separate, downmixed mono WebRTC tracks. The 8 kHz context resamples them.
class CallPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int32Array(4800);
    this.offset = 0;
    this.finished = false;
    this.silentChunks = 0;
    this.port.onmessage = () => {
      this.finished = true;
      if (this.offset) this.send();
      this.port.postMessage("finish");
    };
  }

  send() {
    // Allow delayed speech and CTC phrase boundaries to drain, then skip
    // digital silence (both tracks disconnected on hold).
    if (this.samples.some(value => value !== 0)) this.silentChunks = 0;
    else this.silentChunks++;
    if (this.silentChunks <= 5) {
      this.port.postMessage(this.samples, [this.samples.buffer]);
      this.samples = new Int32Array(4800);
    }
    this.offset = 0;
  }

  process(inputs, outputs) {
    if (this.finished) return false;
    for (let i = 0; i < outputs[0][0].length; i++) {
      for (let channel = 0; channel < 2; channel++) {
        const sample = inputs[channel][0]?.[i] ?? 0;
        this.samples[channel * 2400 + this.offset] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
      }
      if (++this.offset === 2400) this.send();
    }
    return true; // Output remains silent.
  }
}
registerProcessor("call-pcm", CallPcm);
