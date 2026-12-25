import type { SipPhone } from "../sip/SipPhone";

// Only observes the existing tracks. Ownership and playback stay with SIP.js.
export class Capture {
  private context = new AudioContext({ sampleRate: 8000 });
  private node?: AudioWorkletNode;
  private inputs: (MediaStreamAudioSourceNode | undefined)[] = [];
  private timer?: number;
  private stopped = false;

  constructor(private phone: SipPhone, readonly callId: string) {}

  async start(send: (chunk: Int32Array | "finish") => void, fail: () => void) {
    await Promise.all([this.context.resume(), this.context.audioWorklet.addModule("/call-pcm.js")]);
    if (this.stopped) return;
    this.node = new AudioWorkletNode(this.context, "call-pcm", {
      numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 1, channelCountMode: "explicit"
    });
    this.node.onprocessorerror = fail;
    this.node.port.onmessage = event => send(event.data);
    this.node.connect(this.context.destination);
    this.sync();
    // A re-INVITE may replace a sender without a remote track event.
    this.timer = window.setInterval(() => {
      try { this.sync(); } catch { fail(); }
    }, 500);
  }

  sync() {
    if (!this.node || this.stopped) return;
    const tracks = this.phone.transcriptionTracks(this.callId);
    for (let i = 0; i < 2; i++) {
      const track = tracks[i];
      const input = this.inputs[i];
      if (track === input?.mediaStream.getAudioTracks()[0]) continue;
      input?.disconnect();
      this.inputs[i] = track ? this.context.createMediaStreamSource(new MediaStream([track])) : undefined;
      this.inputs[i]?.connect(this.node, 0, i);
    }
  }

  finish() {
    if (this.stopped) return;
    this.detach();
    this.node?.port.postMessage("finish");
  }

  private detach() {
    this.stopped = true;
    window.clearInterval(this.timer);
    this.inputs.forEach(input => input?.disconnect());
    this.inputs = [];
  }

  close() {
    this.detach();
    this.node?.port.close();
    this.node?.disconnect();
    void this.context.close().catch(() => undefined);
  }
}
