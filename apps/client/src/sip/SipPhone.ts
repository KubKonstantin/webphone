import {
  Invitation,
  Inviter,
  Registerer,
  RegistererState,
  Session,
  SessionState,
  UserAgent,
  type InvitationAcceptOptions,
  type InviterOptions,
  type UserAgentOptions
} from "sip.js";
import { CallNotifications } from "../notifications/CallNotifications";
import { ContactPresence } from "./ContactPresence";
import { Ringtone } from "../audio/Ringtone";
import { defaultAudioPreferences, microphoneConstraints, setAudioOutput, type AudioPreferences } from "../audio/devices";
import { ApiError, api, type CallRecord, type CallStatus, type SipCredentials } from "../api";

export type RegistrationState = "offline" | "connecting" | "registered" | "error";
export type CallUiState = "idle" | "incoming" | "calling" | "establishing" | "active" | "ending";
export type DtmfMode = "rtp" | "info";

export type PhoneSnapshot = {
  registration: RegistrationState;
  dnd: boolean;
  audioPlaybackBlocked: boolean;
  callState: CallUiState;
  callId?: string;
  transferringTo?: string;
  direction?: "incoming" | "outgoing";
  remote?: string;
  muted: boolean;
  held: boolean;
  dtmfMode: DtmfMode;
  volume: number;
  error?: string;
  hangupReason?: string;
  sipProfileForbidden: boolean;
  sipIdentity?: string;
  credentialsExpiresAt?: number;
  historyRevision: number;
};

type ActiveCall = {
  id: string;
  session: Session;
  direction: "incoming" | "outgoing";
  remote: string;
  startedAt: Date;
  answeredAt?: Date;
  requestedStatus?: CallStatus;
  transferAccepted: boolean;
  hangupWhenEstablished: boolean;
  persisted: boolean;
  hangupReason?: string;
  mediaCleanup?: () => void;
  remoteBye?: boolean;
};

type SessionWithPeerConnection = Session & {
  sessionDescriptionHandler?: { peerConnection?: RTCPeerConnection };
};

export class SipPhone {
  readonly notifications = new CallNotifications();
  readonly presence = new ContactPresence();
  private userAgent?: UserAgent;
  private registerer?: Registerer;
  private credentials?: SipCredentials;
  private pendingCredentials?: SipCredentials;
  private activeCall?: ActiveCall;
  private remoteAudio?: HTMLAudioElement;
  private ringtone = new Ringtone();
  private audioPreferences: AudioPreferences = { ...defaultAudioPreferences };
  private dndStorageKey?: string;
  private refreshTimer?: number;
  private reconnectTimer?: number;
  private subscribers = new Set<(snapshot: PhoneSnapshot) => void>();
  private disposed = false;
  private sessionExpired = false;
  private snapshot: PhoneSnapshot = {
    registration: "offline",
    dnd: false,
    audioPlaybackBlocked: false,
    callState: "idle",
    muted: false,
    held: false,
    dtmfMode: "rtp",
    volume: 1,
    sipProfileForbidden: false,
    historyRevision: 0
  };

  subscribe(listener: (snapshot: PhoneSnapshot) => void): () => void {
    this.subscribers.add(listener);
    listener(this.snapshot);
    return () => this.subscribers.delete(listener);
  }

  setRemoteAudioElement(element: HTMLAudioElement | null): void {
    this.remoteAudio = element ?? undefined;
    if (this.remoteAudio) {
      this.remoteAudio.volume = this.snapshot.volume;
      void setAudioOutput(this.remoteAudio, this.audioPreferences.outputId)
        .catch((error) => this.update({ error: this.errorMessage(error) }));
    }
  }

  configureUser(login: string): void {
    this.notifications.configureUser(login);
    this.dndStorageKey = `web-phone.dnd.${login}`;
    try { this.update({ dnd: localStorage.getItem(this.dndStorageKey) === "true" }); }
    catch { this.update({ dnd: false }); }
  }

  setDnd(dnd: boolean): void {
    this.update({ dnd });
    try { if (this.dndStorageKey) localStorage.setItem(this.dndStorageKey, String(dnd)); }
    catch { this.update({ error: "Не удалось сохранить режим DND в браузере" }); }
    if (dnd && this.snapshot.callState === "incoming") {
      void this.reject().catch((error) => this.update({ error: this.errorMessage(error) }));
    }
  }

  async setAudioPreferences(preferences: AudioPreferences): Promise<void> {
    const previous = this.audioPreferences;
    try {
      await this.ringtone.configure(preferences.outputId, preferences.ringtoneId, preferences.ringtoneTone);
      if (this.remoteAudio) await setAudioOutput(this.remoteAudio, preferences.outputId);
      this.audioPreferences = { ...preferences };
    } catch (error) {
      if (this.remoteAudio) await setAudioOutput(this.remoteAudio, previous.outputId).catch(() => undefined);
      await this.ringtone.configure(previous.outputId, previous.ringtoneId, previous.ringtoneTone).catch(() => undefined);
      throw error;
    }
  }

  async testRingtone(): Promise<void> {
    if (this.activeCall) throw new Error("Проверка звука доступна вне звонка");
    await this.ringtone.start(true);
  }

  stopAudioTest(): void {
    if (!this.activeCall) this.stopRingtone();
  }

  async resumeAudio(): Promise<void> {
    try {
      if (this.snapshot.callState === "incoming") await this.ringtone.start();
      else if (this.remoteAudio?.srcObject) await this.remoteAudio.play();
      await this.ringtone.unlock();
      this.update({ audioPlaybackBlocked: false });
    } catch (error) {
      this.update({ audioPlaybackBlocked: true, error: this.errorMessage(error) });
    }
  }

  async start(): Promise<void> {
    this.disposed = false;
    this.sessionExpired = false;
    document.addEventListener("pointerdown", this.unlockRingtone, { once: true });
    document.addEventListener("keydown", this.unlockRingtone, { once: true });
    await this.refreshCredentials(true);
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.notifications.close();
    window.clearTimeout(this.refreshTimer);
    window.clearTimeout(this.reconnectTimer);
    this.stopRingtone();
    document.removeEventListener("pointerdown", this.unlockRingtone);
    document.removeEventListener("keydown", this.unlockRingtone);
    await this.endCall("cancelled").catch(() => undefined);
    await this.disconnectCurrentAgent();
    this.ringtone.dispose();
    this.update({ registration: "offline", callState: "idle" });
  }

  async call(destination: string): Promise<void> {
    if (!this.userAgent || !this.credentials || this.snapshot.registration !== "registered") {
      throw new Error("SIP ещё не зарегистрирован");
    }
    if (this.activeCall) throw new Error("Уже есть активный звонок");

    const target = this.makeTarget(destination);
    this.stopRingtone();
    const inviterOptions: InviterOptions = {
      earlyMedia: true,
      sessionDescriptionHandlerOptions: this.mediaOptions()
    };
    const inviter = new Inviter(this.userAgent, target, inviterOptions);
    const active = this.createActiveCall(inviter, "outgoing", destination.trim());
    this.activeCall = active;
    this.bindSession(active);
    this.update({
      callId: active.id,
      callState: "calling",
      direction: "outgoing",
      remote: active.remote,
      error: undefined,
      hangupReason: undefined,
      muted: false,
      held: false
    });
    try {
      await inviter.invite({
        requestDelegate: {
          onProgress: (response) => {
            // SIP.js applies provisional SDP before notifying this delegate.
            if (response.message.statusCode === 183) this.attachRemoteMedia(inviter);
          },
          onRedirect: (response) => { active.hangupReason = this.sipResponseReason(response.message.statusCode); },
          onReject: (response) => { active.hangupReason = this.sipResponseReason(response.message.statusCode); }
        }
      });
    } catch (error) {
      active.requestedStatus = "failed";
      await this.finalizeCall(active);
      throw error;
    }
  }

  async answer(): Promise<void> {
    const call = this.activeCall;
    if (!call || !(call.session instanceof Invitation) || call.session.state !== SessionState.Initial) {
      return;
    }
    this.notifications.close(call.id);
    this.stopRingtone();
    const options: InvitationAcceptOptions = {
      sessionDescriptionHandlerOptions: this.mediaOptions()
    };
    this.update({ callState: "establishing", error: undefined });
    await call.session.accept(options);
  }

  async reject(): Promise<void> {
    const call = this.activeCall;
    if (!call || !(call.session instanceof Invitation)) return;
    this.notifications.close(call.id);
    call.requestedStatus = "rejected";
    this.stopRingtone();
    if (call.session.state === SessionState.Initial) {
      await call.session.reject({ statusCode: 486 });
    }
  }

  async endCall(status: CallStatus = "cancelled"): Promise<void> {
    const call = this.activeCall;
    if (!call) return;
    this.notifications.close(call.id);
    call.requestedStatus = status;
    this.stopRingtone();
    this.update({ callState: "ending" });
    const session = call.session;
    if (session.state === SessionState.Initial) {
      if (session instanceof Inviter) await session.cancel();
      else if (session instanceof Invitation) await session.reject();
    } else if (session.state === SessionState.Establishing) {
      if (session instanceof Inviter) await session.cancel();
      else call.hangupWhenEstablished = true;
    } else if (session.state === SessionState.Established) {
      await session.bye();
    }
  }

  async transfer(destination: string): Promise<void> {
    const call = this.activeCall;
    if (!call || this.snapshot.callState !== "active" || call.session.state !== SessionState.Established) {
      throw new Error("Перевод доступен только во время активного звонка");
    }
    if (this.snapshot.transferringTo) return;

    // refer() resolves on send. Keep both transfer controls locked until the SIP response.
    const isCurrent = () => this.activeCall === call && this.snapshot.callState === "active";
    const failed = (error: string) => {
      if (isCurrent()) this.update({ transferringTo: undefined, error });
    };
    try {
      const target = this.makeTarget(destination);
      this.update({ transferringTo: destination.trim(), error: undefined });
      await call.session.refer(target, {
        requestDelegate: {
          onAccept: () => {
            if (!isCurrent()) return;
            call.transferAccepted = true;
            call.requestedStatus = "transferred";
            this.update({ callState: "ending", transferringTo: undefined, held: false, error: undefined });
            void call.session.bye().catch((error) => {
              if (this.activeCall === call) this.update({ error: this.errorMessage(error) });
            });
          },
          onRedirect: () => failed("SIP-сервер перенаправил запрос. Перевод не выполнен."),
          onReject: () => failed("SIP-сервер отклонил перевод")
        }
      });
    } catch (error) {
      failed(this.errorMessage(error));
      throw error;
    }
  }

  setVolume(value: number): void {
    const volume = Math.min(1, Math.max(0, value));
    if (this.remoteAudio) this.remoteAudio.volume = volume;
    this.update({ volume });
  }

  transcriptionTracks(callId: string): (MediaStreamTrack | undefined)[] {
    const call = this.activeCall;
    if (!call || call.id !== callId || this.snapshot.callState !== "active" || this.snapshot.held) return [];
    const pc = this.peerConnection(call.session);
    const audio = ({ track }: RTCRtpSender | RTCRtpReceiver) => track?.kind === "audio" && track.readyState === "live";
    return [
      this.snapshot.muted ? undefined : pc?.getSenders().find(audio)?.track ?? undefined,
      pc?.getReceivers().find(audio)?.track
    ];
  }

  setMuted(muted: boolean): void {
    const peerConnection = this.peerConnection(this.activeCall?.session);
    peerConnection?.getSenders().forEach((sender) => {
      if (sender.track?.kind === "audio") sender.track.enabled = !muted;
    });
    this.update({ muted });
  }

  setDtmfMode(dtmfMode: DtmfMode): void {
    this.update({ dtmfMode });
  }

  async sendDtmf(tone: string): Promise<void> {
    const call = this.activeCall;
    if (!call || call.session.state !== SessionState.Established || !/^[0-9*#]$/.test(tone)) return;
    if (this.snapshot.dtmfMode === "info") {
      await call.session.info({
        requestOptions: {
          body: {
            contentDisposition: "render",
            contentType: "application/dtmf-relay",
            content: `Signal=${tone}\r\nDuration=160`
          }
        }
      }).then(() => this.update({ error: undefined })).catch((error) => {
        this.update({ error: `DTMF INFO: ${this.errorMessage(error)}` });
        throw error;
      });
    } else if (!call.session.sessionDescriptionHandler?.sendDtmf(tone, { duration: 160, interToneGap: 70 })) {
      this.update({ error: "Не удалось отправить RTP DTMF-сигнал" });
    }
  }

  async setHeld(held: boolean): Promise<void> {
    const call = this.activeCall;
    if (!call || call.session.state !== SessionState.Established) {
      throw new Error("Удержание доступно только во время активного звонка");
    }
    await new Promise<void>((resolve, reject) => {
      void call.session.invite({
        sessionDescriptionHandlerOptions: { hold: held } as InvitationAcceptOptions["sessionDescriptionHandlerOptions"] & { hold: boolean },
        requestDelegate: {
          onAccept: () => {
            this.update({ held, error: undefined });
            resolve();
          },
          onReject: (response) => reject(new Error(`SIP-сервер отклонил ${held ? "удержание" : "возврат"}: ${response.message.statusCode}`))
        }
      }).catch(reject);
    }).catch((error) => {
      this.update({ error: this.errorMessage(error) });
      throw error;
    });
  }

  private async refreshCredentials(initial = false): Promise<void> {
    if (this.disposed || this.sessionExpired) return;
    window.clearTimeout(this.refreshTimer);
    try {
      const credentials = await api.sipCredentials();
      if (this.activeCall) {
        this.pendingCredentials = credentials;
        this.scheduleCredentialRefresh(credentials);
        return;
      }
      await this.connect(credentials);
      this.update({ sipProfileForbidden: false });
      this.scheduleCredentialRefresh(credentials);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        this.sessionExpired = true;
        window.clearTimeout(this.reconnectTimer);
        this.pendingCredentials = undefined;
        this.update({ registration: "error", error: "Сессия сайта недоступна. Нажмите «Войти заново»." });
        return;
      }
      if (error instanceof ApiError && error.status === 403) {
        this.update({ registration: "error", sipProfileForbidden: true, error: undefined });
        return;
      }
      this.update({
        registration: initial ? "error" : this.snapshot.registration,
        error: this.errorMessage(error)
      });
      if (!this.disposed) {
        this.refreshTimer = window.setTimeout(() => void this.refreshCredentials(false), 15_000);
      }
    }
  }

  private scheduleCredentialRefresh(credentials: SipCredentials): void {
    const delay = Math.max(5_000, credentials.refreshAfter - Date.now());
    this.refreshTimer = window.setTimeout(() => void this.refreshCredentials(false), delay);
  }

  private async connect(credentials: SipCredentials): Promise<void> {
    this.update({ registration: "connecting", error: undefined });
    await this.disconnectCurrentAgent();
    this.credentials = credentials;

    const uri = UserAgent.makeURI(`sip:${credentials.sipLogin}@${credentials.sipDomain}`);
    if (!uri) throw new Error("Не удалось сформировать SIP URI");

    const options: UserAgentOptions = {
      uri,
      displayName: credentials.displayName,
      authorizationUsername: credentials.sipLogin,
      authorizationPassword: credentials.sipPassword,
      transportOptions: { server: credentials.wssServer },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: credentials.iceServers }
      }
    };

    const userAgent = new UserAgent(options);
    const registerer = new Registerer(userAgent);
    this.userAgent = userAgent;
    this.registerer = registerer;

    userAgent.delegate = {
      onInvite: (invitation) => this.handleIncoming(invitation),
      onConnect: () => this.update({ registration: "connecting" }),
      onDisconnect: (error) => {
        this.update({ registration: "offline", error: error ? this.errorMessage(error) : undefined });
        if (!this.disposed && this.userAgent === userAgent) this.scheduleReconnect();
      }
    };
    registerer.stateChange.addListener((state) => {
      if (this.registerer !== registerer || this.disposed || this.sessionExpired) return;
      if (state === RegistererState.Registered) {
        this.update({ registration: "registered", error: undefined });
      } else if (state === RegistererState.Terminated || state === RegistererState.Unregistered) {
        this.update({ registration: "offline" });
      }
    });

    await userAgent.start();
    await registerer.register();
    // Remove password from the long-lived object after SIP.js copied its options.
    credentials.sipPassword = "";
    this.update({
      sipIdentity: `${credentials.sipLogin}@${credentials.sipDomain}`,
      credentialsExpiresAt: credentials.expiresAt
    });
  }

  private scheduleReconnect(): void {
    if (this.sessionExpired || this.disposed) return;
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(async () => {
      const { userAgent, registerer } = this;
      if (!userAgent || !registerer || this.disposed || this.sessionExpired) return;
      try {
        this.update({ registration: "connecting" });
        await userAgent.reconnect();
        if (this.registerer !== registerer || this.disposed || this.sessionExpired) return;
        // A re-REGISTER can succeed without a state change. Wait for the response before subscribing.
        await registerer.register({
          requestDelegate: {
            onAccept: () => {
              if (this.registerer === registerer && !this.disposed && !this.sessionExpired && this.snapshot.registration === "connecting") {
                this.update({ registration: "registered", error: undefined });
              }
            }
          }
        });
      } catch (error) {
        if (this.registerer !== registerer || this.disposed || this.sessionExpired) return;
        this.update({ registration: "error", error: this.errorMessage(error) });
        this.scheduleReconnect();
      }
    }, 4_000);
  }

  private handleIncoming(invitation: Invitation): void {
    if (this.snapshot.dnd) {
      void this.rejectDndCall(invitation);
      return;
    }
    if (this.activeCall) {
      void invitation.reject({ statusCode: 486 });
      return;
    }
    const remote = invitation.remoteIdentity.uri.user
      || invitation.remoteIdentity.displayName
      || invitation.remoteIdentity.uri.toString();
    const active = this.createActiveCall(invitation, "incoming", remote);
    this.activeCall = active;
    this.bindSession(active);
    this.update({
      callId: active.id,
      callState: "incoming",
      direction: "incoming",
      remote,
      muted: false,
      hangupReason: undefined,
      error: undefined
    });
    this.notifications.show(active.id, remote);
    this.startRingtone();
  }

  private async rejectDndCall(invitation: Invitation): Promise<void> {
    const now = new Date().toISOString();
    try {
      await invitation.reject({ statusCode: 486 });
      await api.saveCall({
        id: crypto.randomUUID(), direction: "incoming",
        remote: invitation.remoteIdentity.uri.user || invitation.remoteIdentity.uri.toString(),
        startedAt: now, endedAt: new Date().toISOString(), durationSeconds: 0, status: "rejected"
      });
      this.update({ historyRevision: this.snapshot.historyRevision + 1 });
    } catch (error) {
      this.update({ error: this.errorMessage(error) });
    }
  }

  private createActiveCall(session: Session, direction: "incoming" | "outgoing", remote: string): ActiveCall {
    return {
      id: crypto.randomUUID(),
      session,
      direction,
      remote,
      startedAt: new Date(),
      transferAccepted: false,
      hangupWhenEstablished: false,
      persisted: false
    };
  }

  private bindSession(call: ActiveCall): void {
    call.session.delegate = {
      ...call.session.delegate,
      onSessionDescriptionHandler: (handler) => {
        const peerConnection = (handler as { peerConnection?: RTCPeerConnection }).peerConnection;
        if (!peerConnection) return;
        call.mediaCleanup?.();
        const onTrack = () => this.attachRemoteMedia(call.session, peerConnection);
        peerConnection.addEventListener("track", onTrack);
        call.mediaCleanup = () => peerConnection.removeEventListener("track", onTrack);
      },
      onBye: (bye) => {
        // A custom onBye delegate replaces SIP.js automatic 200 OK response.
        void bye.accept().catch((error) => this.update({ error: this.errorMessage(error) }));
        call.remoteBye = true;
        const reasonHeader = bye.request.getHeader("Reason");
        call.hangupReason = this.reasonHeaderText(reasonHeader) ?? "Разговор завершён удалённой стороной";
      },
      onCancel: () => {
        call.hangupReason = "Вызов отменён вызывающей стороной";
      }
    };
    call.session.stateChange.addListener((state) => {
      if (state === SessionState.Establishing) {
        this.update({ callState: "establishing" });
      } else if (state === SessionState.Established) {
        call.answeredAt = new Date();
        this.attachRemoteMedia(call.session);
        this.update({ callState: call.hangupWhenEstablished ? "ending" : "active", error: undefined });
        if (call.hangupWhenEstablished) void call.session.bye();
      } else if (state === SessionState.Terminating) {
        this.update({ callState: "ending" });
      } else if (state === SessionState.Terminated) {
        void this.finalizeCall(call);
      }
    });
  }

  private attachRemoteMedia(session: Session, peerConnection = this.peerConnection(session)): void {
    if (!peerConnection || !this.remoteAudio || this.activeCall?.session !== session) return;
    const stream = this.remoteAudio.srcObject instanceof MediaStream ? this.remoteAudio.srcObject : new MediaStream();
    peerConnection.getReceivers().forEach((receiver) => {
      if (receiver.track?.kind === "audio" && !stream.getTracks().includes(receiver.track)) stream.addTrack(receiver.track);
    });
    if (!stream.getAudioTracks().length) return;
    this.remoteAudio.srcObject = stream;
    this.remoteAudio.volume = this.snapshot.volume;
    void this.remoteAudio.play().catch(() => {
      if (this.activeCall?.session === session) this.update({ audioPlaybackBlocked: true });
    });
  }

  private peerConnection(session?: Session): RTCPeerConnection | undefined {
    return (session as SessionWithPeerConnection | undefined)?.sessionDescriptionHandler?.peerConnection;
  }

  private cleanupMedia(): void {
    if (!this.remoteAudio) return;
    this.remoteAudio.pause();
    this.remoteAudio.srcObject = null;
  }

  private readonly unlockRingtone = (): void => {
    void this.ringtone.unlock().catch(() => undefined);
  };

  private startRingtone(): void {
    void this.ringtone.start().catch((error) => {
      if (this.snapshot.callState === "incoming") {
        this.update({ audioPlaybackBlocked: true, error: `Рингтон: ${this.errorMessage(error)}` });
      }
    });
  }

  private stopRingtone(): void {
    this.ringtone.stop();
  }

  private async finalizeCall(call: ActiveCall): Promise<void> {
    if (call.persisted) return;
    call.persisted = true;
    this.notifications.close(call.id);
    call.mediaCleanup?.();
    await Promise.resolve();
    const endedAt = new Date();
    const status = this.resolveStatus(call);
    const durationSeconds = call.answeredAt
      ? Math.max(0, Math.round((endedAt.getTime() - call.answeredAt.getTime()) / 1000))
      : 0;
    const record: CallRecord = {
      id: call.id,
      direction: call.direction,
      remote: call.remote,
      startedAt: call.startedAt.toISOString(),
      ...(call.answeredAt ? { answeredAt: call.answeredAt.toISOString() } : {}),
      endedAt: endedAt.toISOString(),
      durationSeconds,
      status
    };
    const wasCurrentCall = this.activeCall?.id === call.id;
    this.stopRingtone();
    this.cleanupMedia();
    if (this.activeCall?.id === call.id) this.activeCall = undefined;
    this.update({
      callState: "idle",
      transferringTo: undefined,
      audioPlaybackBlocked: false,
      direction: undefined,
      remote: undefined,
      muted: false,
      held: false,
      hangupReason: call.hangupReason,
      historyRevision: this.snapshot.historyRevision + 1
    });
    if (wasCurrentCall && call.remoteBye && !this.disposed && !this.activeCall) {
      void this.ringtone.playEnded().catch(() => {
        if (!this.activeCall && !this.disposed) this.update({ error: "Не удалось воспроизвести звук завершения вызова. Проверьте настройки звука." });
      });
    }
    await api.saveCall(record).catch((error) => this.update({ error: `История: ${this.errorMessage(error)}` }));

    if (this.pendingCredentials && !this.disposed) {
      const pending = this.pendingCredentials;
      this.pendingCredentials = undefined;
      await this.connect(pending).catch((error) => this.update({ registration: "error", error: this.errorMessage(error) }));
      this.scheduleCredentialRefresh(pending);
    }
  }

  private resolveStatus(call: ActiveCall): CallStatus {
    if (call.transferAccepted) return "transferred";
    if (call.requestedStatus) return call.requestedStatus;
    if (call.answeredAt) return "completed";
    return call.direction === "incoming" ? "missed" : "failed";
  }

  private makeTarget(destination: string) {
    const value = destination.trim();
    if (!value || !this.credentials) throw new Error("Введите номер или SIP URI");
    const normalized = value.startsWith("sip:") ? value : `sip:${value}@${this.credentials.sipDomain}`;
    const target = UserAgent.makeURI(normalized);
    if (!target) throw new Error("Некорректный номер или SIP URI");
    return target;
  }

  private mediaOptions() {
    return {
      constraints: { audio: microphoneConstraints(this.audioPreferences.inputId), video: false },
      peerConnectionConfiguration: { iceServers: this.credentials?.iceServers ?? [] }
    };
  }

  private async disconnectCurrentAgent(): Promise<void> {
    window.clearTimeout(this.reconnectTimer);
    this.presence.disconnect();
    const registerer = this.registerer;
    const userAgent = this.userAgent;
    this.registerer = undefined;
    this.userAgent = undefined;
    if (userAgent) userAgent.delegate = undefined;
    if (registerer && registerer.state === RegistererState.Registered) {
      await registerer.unregister().catch(() => undefined);
    }
    await userAgent?.stop().catch(() => undefined);
  }

  private update(patch: Partial<PhoneSnapshot>): void {
    if (patch.registration && patch.registration !== this.snapshot.registration) {
      if (patch.registration === "registered" && this.userAgent && this.credentials) {
        this.presence.connect(this.userAgent, this.credentials.sipDomain);
      } else {
        this.presence.disconnect();
      }
    }
    this.snapshot = { ...this.snapshot, ...patch };
    this.subscribers.forEach((listener) => listener(this.snapshot));
  }

  private sipResponseReason(statusCode: number | undefined): string {
    const reasons: Record<number, string> = {
      403: "403 — вызов запрещён",
      404: "404 — номер не найден",
      408: "408 — истекло время ожидания ответа",
      480: "480 — абонент временно недоступен",
      484: "484 — неполный или некорректный номер",
      486: "486 — абонент занят",
      487: "487 — вызов отменён",
      488: "488 — несовместимые параметры вызова",
      500: "500 — внутренняя ошибка SIP-сервера",
      502: "502 — ошибка SIP-шлюза",
      503: "503 — SIP-сервис временно недоступен",
      603: "603 — вызов отклонён абонентом"
    };
    if (statusCode === undefined) return "Вызов завершён SIP-сервером";
    return reasons[statusCode] ?? `${statusCode} — вызов завершён`;
  }

  private reasonHeaderText(header: string | undefined): string | undefined {
    if (!header) return undefined;
    const cause = /cause\s*=\s*(\d+)/i.exec(header)?.[1];
    if (cause && /^\s*Q\.850/i.test(header)) return this.q850Reason(Number(cause));
    if (cause) return this.sipResponseReason(Number(cause));
    return /text\s*=\s*"([^"]+)"/i.exec(header)?.[1];
  }

  private q850Reason(cause: number): string {
    const reasons: Record<number, string> = {
      16: "Разговор завершён удалённой стороной",
      17: "Абонент занят",
      18: "Абонент не отвечает",
      19: "Нет ответа от абонента",
      21: "Вызов отклонён",
      27: "Направление недоступно",
      28: "Некорректный номер",
      34: "Нет свободных каналов",
      38: "Сетевая ошибка",
      41: "Временная ошибка сети",
      47: "Недостаточно ресурсов",
      57: "Услуга не разрешена",
      58: "Услуга недоступна",
      88: "Несовместимые параметры вызова",
      102: "Истекло время ожидания"
    };
    return reasons[cause] ?? `Вызов завершён (Q.850: ${cause})`;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
