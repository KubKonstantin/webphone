import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { UserAgent } from "sip.js";
import { loadSource } from "./helpers.mjs";

const { DOMParser } = new JSDOM().window;
const { parsePresence, presenceAddress } = loadSource("sip/ContactPresence.ts", {
  modules: { "sip.js": {} }, globals: { DOMParser }
});

const pidf = (...states) => `<presence xmlns="urn:ietf:params:xml:ns:pidf" entity="sip:alice@pbx.test">
  ${states.map((value, i) => `<tuple id="t${i}"><status><basic>${value}</basic></status></tuple>`).join("")}
</presence>`;

test("presence considers only letters in a contact's user part", () => {
  for (const number of ["101", "+79991234567", "*12#", "sip:101@host.test", "101@host.test", "sip:789", "sip:%31@host.test", "sip:a:b@host.test", "sip:alice@host?body=x", "bob%0D%0A", "not a number", "sip:101@pbx.test;transport=tcp"]) {
    assert.equal(presenceAddress(number), undefined, number);
  }
  assert.equal(presenceAddress(" user_23 "), "user_23");
  assert.equal(presenceAddress("SIP:Alex.5@PBX.TEST:5060"), "Alex.5@pbx.test:5060");
  assert.equal(presenceAddress("a+b@pbx.test"), "a%2Bb@pbx.test");
  assert.equal(presenceAddress("123Я"), encodeURIComponent("123Я"));
});

test("PIDF needs an explicit status, supports namespaces and combines devices", () => {
  assert.equal(parsePresence(pidf("closed", "open")), "online");
  assert.equal(parsePresence(pidf("closed", "closed")), "offline");
  assert.equal(parsePresence('<p:presence xmlns:p="urn:ietf:params:xml:ns:pidf"><p:tuple><p:status><p:basic>open</p:basic></p:status></p:tuple></p:presence>'), "online");
  for (const body of ["", "<broken", "<presence><note>online</note></presence>", pidf(), pidf("busy"), pidf("closed", ""), pidf("open").replace("urn:ietf:params:xml:ns:pidf", "urn:other")]) {
    assert.equal(parsePresence(body), "unknown", body);
  }
});

function setup() {
  const timers = new Map();
  let next = 0;
  const window = {
    setTimeout(fn) { timers.set(++next, fn); return next; },
    clearTimeout(id) { timers.delete(id); }
  };
  const drain = () => {
    for (const [id, fn] of timers) { timers.delete(id); fn(); }
  };
  const subscribers = [];
  class SubscriptionDialog {
    terminate() { this.terminated = true; }
  }
  class Subscriber {
    constructor(agent, target, event, options) {
      this.agent = agent;
      this.uri = target.toString();
      this.event = event;
      this.headers = options.extraHeaders;
      subscribers.push(this);
    }
    stateChange = { addListener: (listener) => { this.stateChanged = listener; } };
    async subscribe() { this.started = true; }
    async unsubscribe() { this.stopped = true; this.stateChanged("Terminated"); }
    notify(body, state = "active;expires=60", type = "application/pidf+xml; charset=utf-8") {
      let accepted = false;
      this.delegate.onNotify({
        request: { body, getHeader: (name) => ({ "Subscription-State": state, "Content-Type": type })[name] },
        async accept() { accepted = true; }
      });
      assert.equal(accepted, true);
    }
  }
  const { SipPhone } = loadSource("sip/SipPhone.ts", {
    modules: { "sip.js": { Core: { SubscriptionDialog }, UserAgent, Subscriber, SubscriptionState: { Terminated: "Terminated" } }, "../api": {} },
    globals: { window, DOMParser }
  });
  const phone = new SipPhone();
  phone.credentials = { sipDomain: "PBX.test" };
  phone.userAgent = {};
  return { phone, drain, subscribers, SubscriptionDialog };
}

test("shares SUBSCRIBE across aliases and cleans up on removal, including queued entries", () => {
  const { phone, drain, subscribers } = setup();
  const states = [];
  const stop = phone.presence.watch("alice", (status) => states.push(status));
  const stopOther = phone.presence.watch("sip:alice@pbx.test", () => {});
  assert.equal(phone.presence.watch("sip:202@pbx.test", () => assert.fail()), undefined);
  drain();
  assert.equal(subscribers.length, 0);
  phone.update({ registration: "registered" });
  phone.presence.watch("bob", () => {})();
  drain();
  assert.equal(subscribers.length, 1);
  const [sub] = subscribers;
  assert.ok(sub.started);
  assert.equal(sub.uri, "sip:alice@pbx.test");
  assert.equal(sub.event, "presence");
  assert.ok(sub.headers.includes("Accept: application/pidf+xml"));
  sub.notify(pidf("open"));
  assert.equal(states.at(-1), "online");
  stopOther();
  assert.ok(!sub.stopped);
  sub.notify(pidf("closed"));
  assert.equal(states.at(-1), "offline");
  stop();
  assert.ok(sub.stopped);
  sub.notify(pidf("open"));
  assert.equal(states.at(-1), "offline");
});

test("disconnect, subscription loss and unsupported data never imply offline or block calls", () => {
  const { phone, drain, subscribers, SubscriptionDialog } = setup();
  let status;
  phone.update({ registration: "registered", callState: "active" });
  phone.presence.watch("sip:Иван@other.test", (value) => { status = value; });
  drain();
  const [sub] = subscribers;
  assert.equal(sub.uri, "sip:" + encodeURIComponent("Иван") + "@other.test");
  sub.notify(pidf("closed"), "pending");
  assert.equal(status, "unknown");
  sub.notify(pidf("closed"), "active", "text/plain");
  assert.equal(status, "unknown");
  sub.notify(pidf("open"));
  assert.equal(status, "online");
  sub.dialog = new SubscriptionDialog();
  phone.userAgent.isConnected = () => false;
  phone.update({ registration: "offline" });
  assert.ok(sub.dialog.terminated);
  assert.ok(!sub.stopped, "no unsubscribe on a closed socket");
  assert.equal(status, "unknown");
  phone.userAgent = {};
  phone.update({ registration: "registered" });
  drain();
  assert.equal(subscribers.length, 2);
  sub.notify(pidf("closed"));
  assert.equal(status, "unknown");
  subscribers[1].notify(pidf("open"));
  assert.equal(status, "online");
  subscribers[1].stateChanged("Terminated");
  assert.equal(status, "unknown");
  assert.equal(phone.snapshot.error, undefined);
  assert.equal(phone.snapshot.callState, "active");
});
