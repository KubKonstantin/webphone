import { useLayoutEffect, useRef, useState } from "react";
import type { PhoneSnapshot, SipPhone } from "../sip/SipPhone";
import { Capture } from "../transcription/capture";
import { mergeLines, type Line } from "../transcription/decoder";

type Phase = "off" | "loading" | "ready" | "starting" | "live" | "finishing";
type Props = { phone: SipPhone; snapshot: PhoneSnapshot };

export function CallTranscript({ phone, snapshot }: Props) {
  const [phase, setPhase] = useState<Phase>("off");
  const [error, setError] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const worker = useRef<Worker | null>(null);
  const capture = useRef<Capture | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const active = snapshot.callState === "active";

  function release() {
    window.clearTimeout(timer.current);
    capture.current?.close();
    capture.current = null;
    worker.current?.terminate();
    worker.current = null;
  }

  function stop(message = "") {
    release();
    setError(message);
    setPhase("off");
  }

  function prepare() {
    setError("");
    setPhase("loading");
    try {
      const model = new Worker(new URL("../transcription/tone.worker.ts", import.meta.url), { type: "module" });
      worker.current = model;
      const fail = () => {
        if (worker.current === model) stop("Ошибка T-one. Проверьте загрузку модели и поддержку WebAssembly.");
      };
      timer.current = window.setTimeout(fail, 180000);
      model.onerror = fail;
      model.onmessage = ({ data }) => {
        if (worker.current !== model) return;
        switch (data.type) {
          case "ready":
            window.clearTimeout(timer.current);
            setPhase("ready");
            break;
          case "lines":
            setLines(prev => mergeLines(prev, data.changes));
            break;
          case "done":
            stop();
            break;
          case "error":
            fail();
            break;
        }
      };
      model.postMessage("init");
    } catch {
      stop("Не удалось запустить T-one в этом браузере.");
    }
  }

  async function start() {
    const model = worker.current;
    if (!model || !active || !snapshot.callId || snapshot.held) return;
    setLines([]);
    setPhase("starting");
    const fail = () => {
      if (model === worker.current) stop("Не удалось получить звук звонка. Проверьте HTTPS и поддержку AudioWorklet.");
    };
    try {
      const stream = new Capture(phone, snapshot.callId);
      capture.current = stream;
      let pending = 0;
      model.addEventListener("message", ({ data }) => { if (data.type === "ack") pending--; });
      await stream.start(chunk => {
        if (worker.current !== model) return;
        if (chunk === "finish") {
          stream.close();
          capture.current = null;
          model.postMessage("finish");
        } else if (++pending > 10) {
          stop("Устройство не успевает распознавать речь. Расшифровка остановлена.");
        } else {
          model.postMessage(chunk, [chunk.buffer]);
        }
      }, fail);
      if (worker.current === model) setPhase("live");
    } catch { fail(); }
  }

  function finish() {
    if (phase !== "live") return;
    setPhase("finishing");
    capture.current?.finish();
    timer.current = window.setTimeout(() => stop("Не удалось обработать конец фразы."), 10000);
  }

  useLayoutEffect(() => release, []);
  useLayoutEffect(() => {
    setLines([]);
    setError("");
    if (capture.current || phase === "finishing") stop();
  }, [snapshot.callId]);
  useLayoutEffect(() => {
    if (!active && phase === "starting") stop();
    else if (!active && phase === "live") finish();
    else if (phase === "live") {
      try { capture.current?.sync(); }
      catch { stop("Не удалось переключить аудиодорожки."); }
    }
  }, [active, phase, snapshot.muted, snapshot.held]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [lines]);

  const status = {
    off: "T-one · В браузере · Загрузка 144 МБ",
    loading: "Загружаем модель…",
    ready: active ? "Модель готова" : "Модель готова. Начните после соединения.",
    starting: "Подключаем звук…",
    live: snapshot.held ? "На удержании" : snapshot.muted ? "Только собеседник" : "Идёт расшифровка",
    finishing: "Завершаем последнюю фразу…"
  }[phase];

  return (
    <section className="transcript panel" aria-label="Расшифровка разговора">
      <div className="transcript-header">
        <div><strong>Расшифровка</strong><small role="status">{status}</small></div>
        {phase === "off" && <button className="secondary-button" onClick={prepare}>Загрузить</button>}
        {phase === "ready" && active && <button className="primary-button" disabled={snapshot.held} onClick={start}>Начать</button>}
        {phase === "live" && <button className="secondary-button" onClick={finish}>Остановить</button>}
        {["loading", "ready", "starting"].includes(phase) && <button className="icon-button" aria-label="Выгрузить модель" onClick={() => stop()}>×</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      {lines.length > 0 && <>
        <div className="transcript-lines" ref={list} role="log">
          {lines.map(line => <p key={line.id} className={line.channel ? "remote" : "local"}>
            <strong>{line.channel ? "Собеседник" : "Вы"}</strong>
            {line.text.trim()}{!line.final && phase === "live" && "…"}
          </p>)}
        </div>
        <small>Последние 200 реплик до следующего звонка. В историю не сохраняются.</small>
        {!["starting", "live", "finishing"].includes(phase) && <button className="secondary-button" onClick={() => setLines([])}>Очистить</button>}
      </>}
    </section>
  );
}
