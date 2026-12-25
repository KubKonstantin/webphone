import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { loadSource } from "./helpers.mjs";

const { Transcript, mergeLines } = loadSource("transcription/decoder.ts");

function frames(local = [], remote = []) {
  const values = new Float32Array(2 * 10 * 35);
  for (const [channel, tokens] of [local, remote].entries()) {
    for (let i = 0; i < 10; i++) values[(channel * 10 + i) * 35 + (tokens[i] ?? 34)] = 1;
  }
  return values;
}

test("greedy CTC keeps separate speakers, collapses repeats and joins chunks without inserting spaces", () => {
  const transcript = new Transcript();
  const lines = mergeLines([], transcript.decode(frames(Array(10).fill(0), [1, 0])));
  assert.equal(lines[0].text, "а");
  assert.equal(lines[1].text, "ба");
  const next = mergeLines(lines, transcript.decode(frames([0, 1, 34, 1, 0, 33, 2])));
  assert.equal(next.length, 2);
  assert.equal(next[0].text, "абба в");
  assert.equal(next[1].text, "ба");
  assert.equal(next[0].final, false);
  assert.equal(transcript.decode(frames())[0].id, 1);
  transcript.decode(frames());
  assert.equal(transcript.decode(frames())[0].final, true);
  assert.equal(transcript.decode(frames([1]))[0].id, 2);
  assert.equal(mergeLines([], Array.from({ length: 205 }, (_, id) => ({ id })))[0].id, 5);
});

test("worklet preserves channel order across render quanta, clips and flushes the tail with zero padding", () => {
  let Processor;
  const messages = [];
  runInNewContext(readFileSync(new URL("../public/call-pcm.js", import.meta.url), "utf8"), {
    AudioWorkletProcessor: class { port = { postMessage: value => messages.push(value) }; },
    registerProcessor: (_, value) => { Processor = value; }
  });
  const worklet = new Processor();
  const samples = value => new Float32Array(128).fill(value);
  for (let i = 0; i < 19; i++) worklet.process([[samples(1)], [samples(-1)]], [[samples(0)]]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].length, 4800);
  assert.equal(messages[0][2399], 32767);
  assert.equal(messages[0][2400], -32768);
  worklet.process([[], [samples(0.5)]], [[samples(0)]]);
  worklet.port.onmessage({ data: "finish" });
  assert.equal(messages[1][31], 32767);
  assert.equal(messages[1][32], 0);
  assert.equal(messages[1][2432], 16384);
  assert.equal(messages[1][2560], 0);
  assert.equal(messages[2], "finish");
  assert.equal(worklet.process([], []), false);
  messages.length = 0;
  const held = new Processor();
  for (let i = 0; i < 10; i++) held.process([[], []], [[new Float32Array(2400)]]);
  assert.equal(messages.length, 5);
  held.process([[], [samples(0.5)]], [[new Float32Array(2400)]]);
  assert.equal(messages.length, 6);
  assert.equal(messages[5][2400], 16384);
});

test("only the current active call exposes live audio, with mute, hold and replacement respected", () => {
  const { SipPhone } = loadSource("sip/SipPhone.ts", { modules: { "sip.js": {}, "../api": {} } });
  const phone = new SipPhone();
  let local = { kind: "audio", readyState: "live" };
  const remote = { kind: "audio", readyState: "live" };
  const peerConnection = {
    getSenders: () => [{ track: { kind: "video" } }, { track: local }],
    getReceivers: () => [{ track: remote }]
  };
  phone.activeCall = { id: "current", session: { sessionDescriptionHandler: { peerConnection } } };
  const tracks = () => [...phone.transcriptionTracks("current")];
  phone.update({ callState: "calling" });
  assert.deepEqual(tracks(), []);
  phone.update({ callState: "active" });
  assert.equal(phone.transcriptionTracks("other").length, 0);
  assert.deepEqual(tracks(), [local, remote]);
  phone.setMuted(true);
  assert.deepEqual(tracks(), [undefined, remote]);
  phone.update({ held: true });
  assert.deepEqual(tracks(), []);
  local = { kind: "audio", readyState: "live", id: "new" };
  remote.readyState = "ended";
  phone.update({ held: false, muted: false });
  assert.deepEqual(tracks(), [local, undefined]);
  phone.update({ callState: "ending" });
  assert.deepEqual(tracks(), []);
});
