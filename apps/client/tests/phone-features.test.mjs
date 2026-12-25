import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSource } from "./helpers.mjs";

const SessionState = { Initial: "Initial", Establishing: "Establishing", Established: "Established", Terminating: "Terminating", Terminated: "Terminated" };
class FakeStream {
  tracks = [];
  addTrack(track) { this.tracks.push(track); }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter((track) => track.kind === "audio"); }
}
class Invitation {
  state = SessionState.Initial;
  remoteIdentity = { uri: { user: "101" } };
  rejected = [];
  stateChange = { addListener: (listener) => { this.listener = listener; } };
  async reject(options) { this.rejected.push(options); this.listener?.(SessionState.Terminated); }
}
class Inviter extends Invitation {
  constructor(ua, target, options) { super(); this.options = options; this.target = target; }
  async invite(options) { this.inviteOptions = options; this.state = SessionState.Establishing; this.listener(this.state); }
}
function setup() {
  const records = [];
  const storage = new Map();
  const { SipPhone } = loadSource("sip/SipPhone.ts", {
    modules: {
      "sip.js": { SessionState, Invitation, Inviter, UserAgent: { makeURI: (value) => value } },
      "../api": { api: { saveCall: async (record) => records.push(record) } }
    },
    globals: {
      MediaStream: FakeStream, crypto: { randomUUID: () => "call-1" },
      localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
      window: { clearInterval() {}, clearTimeout() {} }
    }
  });
  const phone = new SipPhone();
  let ringtoneStarts = 0;
  let endedSounds = 0;
  const notifications = [];
  phone.notifications.show = (...args) => notifications.push({ type: "show", args });
  phone.notifications.close = (...args) => notifications.push({ type: "close", args });
  phone.ringtone = { stop() {}, start() { ringtoneStarts++; return Promise.resolve(); }, async configure() {}, async playEnded() { endedSounds++; } };
  return { phone, records, storage, ringtoneStarts: () => ringtoneStarts, endedSounds: () => endedSounds, notifications };
}
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

test("transfer sends one REFER until the PBX responds and can be retried after rejection", async () => {
  const { phone, records } = setup();
  phone.credentials = { sipDomain: "pbx.test" };
  const session = new Invitation();
  const requests = [];
  session.refer = async (target, { requestDelegate }) => requests.push({ target, requestDelegate });
  session.bye = async () => session.listener(SessionState.Terminated);
  phone.handleIncoming(session);
  await assert.rejects(phone.transfer("201"), /активного звонка/);
  session.state = SessionState.Established;
  session.listener(session.state);

  const local = { kind: "audio", readyState: "live" };
  const remote = { kind: "audio", readyState: "live" };
  session.sessionDescriptionHandler = { peerConnection: {
    getSenders: () => [{ track: local }], getReceivers: () => [{ track: remote }]
  } };
  const callId = phone.snapshot.callId;
  assert.equal(callId, "call-1");
  const tracks = () => [...phone.transcriptionTracks(callId)];

  await phone.transfer("201");
  assert.deepEqual(tracks(), [local, remote]);
  await phone.transfer("202");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].target, "sip:201@pbx.test");
  assert.equal(phone.snapshot.transferringTo, "201");
  requests[0].requestDelegate.onReject();
  assert.deepEqual(tracks(), [local, remote]);
  assert.equal(phone.snapshot.callState, "active");
  assert.equal(phone.snapshot.transferringTo, undefined);
  assert.match(phone.snapshot.error, /отклонил перевод/);
  assert.equal(records.length, 0);

  await phone.transfer("sip:alice@other.test");
  assert.equal(requests[1].target, "sip:alice@other.test");
  assert.equal(phone.snapshot.error, undefined);
  requests[1].requestDelegate.onAccept();
  assert.deepEqual(tracks(), []);
  await flush();
  assert.equal(phone.snapshot.callState, "idle");
  assert.equal(records[0].status, "transferred");
});

test("failed sends release the transfer controls and late responses cannot end a different call", async () => {
  const { phone } = setup();
  phone.credentials = { sipDomain: "pbx.test" };
  const session = new Invitation();
  phone.handleIncoming(session);
  session.state = SessionState.Established;
  session.listener(session.state);
  session.refer = async () => { throw new Error("offline"); };
  await assert.rejects(phone.transfer("202"), /offline/);
  assert.match(phone.snapshot.error, /offline/);
  assert.equal(phone.snapshot.transferringTo, undefined);

  let response;
  session.refer = async (_, options) => { response = options.requestDelegate; };
  await phone.transfer("203");
  session.listener(SessionState.Terminated);
  await flush();
  assert.equal(phone.snapshot.transferringTo, undefined);
  const next = new Invitation();
  phone.handleIncoming(next);
  next.state = SessionState.Established;
  next.listener(next.state);
  response.onAccept();
  assert.equal(phone.snapshot.callState, "active");
  assert.equal(phone.activeCall.session, next);
});

test("DND rejects incoming calls with 486, logs them, and does not disturb an active call", async () => {
  const { phone, records, ringtoneStarts, notifications } = setup();
  phone.setDnd(true);
  const current = { id: "existing" };
  phone.activeCall = current;
  const invitation = new Invitation();
  phone.handleIncoming(invitation);
  await flush();
  assert.equal(invitation.rejected[0].statusCode, 486);
  assert.equal(ringtoneStarts(), 0);
  assert.equal(notifications.filter((event) => event.type === "show").length, 0);
  assert.equal(records[0].status, "rejected");
  assert.equal(records[0].remote, "101");
  assert.equal(phone.activeCall, current);
});

test("DND is scoped to the user, persists, and can be disabled", () => {
  const { phone, storage } = setup();
  phone.configureUser("alice");
  phone.setDnd(true);
  assert.equal(storage.get("web-phone.dnd.alice"), "true");
  phone.configureUser("bob");
  assert.equal(phone.snapshot.dnd, false);
  phone.configureUser("alice");
  assert.equal(phone.snapshot.dnd, true);
  phone.setDnd(false);
  assert.equal(storage.get("web-phone.dnd.alice"), "false");
});

test("enabling DND while ringing stops and rejects the pending call", async () => {
  const { phone, records } = setup();
  const invitation = new Invitation();
  phone.handleIncoming(invitation);
  phone.setDnd(true);
  await flush();
  assert.equal(invitation.rejected[0].statusCode, 486);
  assert.equal(phone.activeCall, undefined);
  assert.equal(phone.snapshot.callState, "idle");
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "rejected");
});

test("183 and track events play early media before answer; DND still allows outgoing calls", async () => {
  const { phone, records } = setup();
  phone.userAgent = {};
  phone.credentials = { sipDomain: "example.test" };
  phone.update({ registration: "registered", dnd: true });
  const audio = { volume: 1, srcObject: null, plays: 0, async play() { this.plays++; }, pause() {} };
  phone.setRemoteAudioElement(audio);
  await phone.setAudioPreferences({ inputId: "usb-mic", outputId: "", ringtoneId: "" });
  await phone.call("200");
  const call = phone.activeCall;
  const session = call.session;
  assert.equal(session.options.earlyMedia, true);
  assert.equal(session.options.sessionDescriptionHandlerOptions.constraints.audio.deviceId.exact, "usb-mic");
  const track = { kind: "audio" };
  let onTrack;
  let removed = false;
  const pc = {
    getReceivers: () => [{ track }],
    addEventListener: (type, listener) => { assert.equal(type, "track"); onTrack = listener; },
    removeEventListener: () => { removed = true; }
  };
  session.sessionDescriptionHandler = { peerConnection: pc };
  session.delegate.onSessionDescriptionHandler(session.sessionDescriptionHandler);
  session.inviteOptions.requestDelegate.onProgress({ message: { statusCode: 180 } });
  assert.equal(audio.plays, 0);
  session.inviteOptions.requestDelegate.onProgress({ message: { statusCode: 183 } });
  assert.equal(audio.plays, 1);
  assert.equal(audio.srcObject.getAudioTracks().length, 1);
  assert.equal(call.answeredAt, undefined);
  assert.notEqual(phone.snapshot.callState, "active");
  onTrack();
  assert.equal(audio.srcObject.getAudioTracks().length, 1, "do not duplicate tracks on repeated progress");
  session.listener(SessionState.Established);
  assert.equal(phone.snapshot.callState, "active");
  assert.ok(call.answeredAt);
  session.listener(SessionState.Terminated);
  await flush();
  assert.equal(audio.srcObject, null);
  assert.equal(removed, true);
  assert.equal(records[0].status, "completed");
  const plays = audio.plays;
  onTrack();
  assert.equal(audio.plays, plays, "late tracks must not restart audio after hangup");
});

test("failed output selection rolls back the conversation and ringtone routes", async () => {
  const { phone } = setup();
  const selected = [];
  phone.remoteAudio = { async setSinkId(id) { selected.push(id); } };
  phone.audioPreferences = { inputId: "", outputId: "old", ringtoneId: "" };
  phone.ringtone.configure = async (id) => { if (id === "new") throw new Error("Device denied"); };
  await assert.rejects(phone.setAudioPreferences({ inputId: "", outputId: "new", ringtoneId: "extra" }));
  assert.deepEqual(selected, ["old"]);
  assert.equal(phone.audioPreferences.outputId, "old");
});

test("incoming notifications close on reject and cancel; neither plays the remote-BYE tone", async () => {
  for (const end of ["reject", "cancel"]) {
    const { phone, notifications, endedSounds } = setup();
    const invitation = new Invitation();
    phone.handleIncoming(invitation);
    assert.equal(notifications.filter((event) => event.type === "show").length, 1);
    if (end === "reject") await phone.reject();
    else { invitation.delegate.onCancel(); invitation.listener(SessionState.Terminated); }
    await flush();
    assert.ok(notifications.some((event) => event.type === "close" && event.args[0] === "call-1"));
    assert.equal(endedSounds(), 0);
  }
});

test("answer closes the notification before accepting the invitation", async () => {
  const { phone, notifications, endedSounds } = setup();
  const invitation = new Invitation();
  invitation.accept = async () => {
    assert.ok(notifications.some((event) => event.type === "close" && event.args[0] === "call-1"));
  };
  phone.handleIncoming(invitation);
  await phone.answer();
  assert.equal(endedSounds(), 0);
});

test("logout suppresses the remote-BYE completion sound", async () => {
  const { phone, endedSounds } = setup();
  const invitation = new Invitation();
  phone.handleIncoming(invitation);
  phone.disposed = true;
  invitation.delegate.onBye({ accept: async () => {}, request: { getHeader: () => undefined } });
  invitation.listener(SessionState.Terminated);
  await flush();
  assert.equal(endedSounds(), 0);
});
