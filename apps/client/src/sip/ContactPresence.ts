import { Core, Subscriber, SubscriptionState, UserAgent } from "sip.js";

export type PresenceStatus = "online" | "offline" | "unknown";

type Watch = {
  address: string;
  update: (status: PresenceStatus) => void;
  entry?: Entry;
};

type Entry = {
  uri: string;
  watchers: Set<Watch>;
  status: PresenceStatus;
  subscriber?: Subscriber;
};

// Only the user part counts. Never copy passwords, headers or dial commands into SUBSCRIBE.
export function presenceAddress(number: string): string | undefined {
  const value = number.trim().replace(/^sip:/i, "");
  const match = /^([^@]+)(?:@([a-z0-9.-]+(?::\d{1,5})?))?$/i.exec(value);
  if (!match || value.length > 512) return;
  let user: string;
  try { user = decodeURIComponent(match[1]!); } catch { return; }
  if (!/\p{L}/u.test(user) || !/^[\p{L}\p{M}\p{N}_.+~*-]+$/u.test(user)) return;
  return encodeURIComponent(user) + (match[2] ? "@" + match[2].toLowerCase() : "");
}

export function parsePresence(body: string): PresenceStatus {
  if (!body || /<!DOCTYPE/i.test(body)) return "unknown";
  const xml = new DOMParser().parseFromString(body, "application/xml");
  const root = xml.documentElement;
  if (root.localName !== "presence" || xml.getElementsByTagName("parsererror").length) return "unknown";
  const ns = root.namespaceURI;
  if (ns && ns !== "urn:ietf:params:xml:ns:pidf") return "unknown";
  const tuples = Array.from(root.getElementsByTagNameNS(ns, "tuple"));
  const states = tuples.map((tuple) => {
    const status = tuple.getElementsByTagNameNS(ns, "status")[0];
    return status?.getElementsByTagNameNS(ns, "basic")[0]?.textContent?.trim();
  });
  if (states.includes("open")) return "online";
  return states.length && states.every((state) => state === "closed") ? "offline" : "unknown";
}

/** One presence subscription per SIP address, shared by all matching contact rows. */
export class ContactPresence {
  private connection?: { agent: UserAgent; domain: string };
  private watches = new Set<Watch>();
  private entries = new Map<string, Entry>();
  private pending = new Set<Entry>();
  private timer?: number;

  connect(agent: UserAgent, domain: string): void {
    if (this.connection?.agent === agent && this.connection.domain === domain) return;
    this.disconnect();
    this.connection = { agent, domain };
    for (const watch of this.watches) this.attach(watch);
  }

  disconnect(): void {
    if (!this.connection) return;
    for (const entry of this.entries.values()) this.remove(entry);
    this.connection = undefined;
    for (const watch of this.watches) {
      watch.entry = undefined;
      watch.update("unknown");
    }
  }

  watch(number: string, update: Watch["update"]): (() => void) | undefined {
    const address = presenceAddress(number);
    if (!address) return;
    const watch: Watch = { address, update };
    this.watches.add(watch);
    this.attach(watch);
    return () => {
      this.watches.delete(watch);
      const entry = watch.entry;
      if (entry?.watchers.delete(watch) && !entry.watchers.size) this.remove(entry);
    };
  }

  private attach(watch: Watch): void {
    if (!this.connection) return watch.update("unknown");
    const { domain } = this.connection;
    const uri = "sip:" + (watch.address.includes("@") ? watch.address : watch.address + "@" + domain.toLowerCase());
    let entry = this.entries.get(uri);
    if (!entry) {
      entry = { uri, status: "unknown", watchers: new Set() };
      this.entries.set(uri, entry);
      this.pending.add(entry);
      if (this.timer === undefined) this.timer = window.setTimeout(this.startNext, 0);
    }
    entry.watchers.add(watch);
    watch.entry = entry;
    watch.update(entry.status);
  }

  // Spread out SUBSCRIBEs after importing a book or reconnecting to the PBX.
  private readonly startNext = () => {
    const entry = this.pending.values().next().value;
    if (entry) {
      this.pending.delete(entry);
      this.subscribe(entry);
    }
    this.timer = this.pending.size ? window.setTimeout(this.startNext, 100) : undefined;
  };

  private subscribe(entry: Entry): void {
    if (!this.connection) return;
    const publish = (status: PresenceStatus) => {
      if (this.entries.get(entry.uri) !== entry || entry.status === status) return;
      entry.status = status;
      for (const watch of entry.watchers) watch.update(status);
    };
    try {
      const target = UserAgent.makeURI(entry.uri);
      if (!target || (target.port !== undefined && (target.port < 1 || target.port > 65535))) return;
      const subscriber = new Subscriber(this.connection.agent, target, "presence", {
        extraHeaders: ["Accept: application/pidf+xml"]
      });
      entry.subscriber = subscriber;
      subscriber.delegate = {
        onNotify: (notification) => {
          void notification.accept().catch(() => undefined);
          const request = notification.request;
          const state = request.getHeader("Subscription-State")?.split(";")[0]?.trim().toLowerCase();
          const type = request.getHeader("Content-Type")?.split(";")[0]?.trim().toLowerCase();
          publish(state === "active" && type === "application/pidf+xml" ? parsePresence(request.body) : "unknown");
        }
      };
      subscriber.stateChange.addListener((state) => {
        if (state === SubscriptionState.Terminated) publish("unknown");
      });
      void subscriber.subscribe().catch(() => publish("unknown"));
    } catch {
      // Invalid or unsupported targets should never interfere with calls or registration.
      publish("unknown");
    }
  }

  private remove(entry: Entry): void {
    this.entries.delete(entry.uri);
    this.pending.delete(entry);
    if (!this.pending.size && this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    const subscriber = entry.subscriber;
    if (!subscriber || subscriber.state === SubscriptionState.Terminated) return;
    // On transport loss there is no socket for an Expires: 0 request. Stop local refresh timers.
    const dialog = subscriber.dialog;
    if (dialog && dialog instanceof Core.SubscriptionDialog && !this.connection?.agent.isConnected()) {
      dialog.terminate();
    } else {
      void subscriber.unsubscribe().catch(() => undefined);
    }
  }
}
