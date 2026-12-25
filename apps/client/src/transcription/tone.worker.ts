import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm";
import { Transcript } from "./decoder";

env.wasm.numThreads = 1;
const silence = new Int32Array(2 * 2400);
const transcript = new Transcript();
let session: InferenceSession;
let state: Tensor = new Tensor("float16", new Uint16Array(2 * 219729), [2, 219729]);

async function run(samples: Int32Array) {
  const signal = new Tensor("int32", samples, [2, 2400, 1]);
  const { logprobs, state_next } = await session.run({ signal, state });
  if (!logprobs || !state_next || logprobs.type !== "float32") throw new Error("Unexpected T-one outputs");
  state = state_next;
  const changes = transcript.decode(logprobs.data as Float32Array);
  if (changes.length) self.postMessage({ type: "lines", changes });
}

async function processMessage(data: Int32Array | "init" | "finish") {
  if (data === "init") {
    session = await InferenceSession.create("/t-one-106f3b0.onnx", { executionProviders: ["wasm"] });
    await run(silence);
    self.postMessage({ type: "ready" });
  } else if (data === "finish") {
    await run(silence);
    await run(silence);
    self.postMessage({ type: "done" });
  } else {
    await run(data);
    self.postMessage({ type: "ack" });
  }
}

// Never run two chunks with the same recurrent state.
let pending = Promise.resolve();
self.onmessage = event => {
  pending = pending.then(() => processMessage(event.data)).catch(() => {
    self.postMessage({ type: "error" });
  });
};
