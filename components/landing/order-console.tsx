"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Aperture, ArrowLeftRight, ArrowUpRight, Check, ChevronRight, FileCheck2, FileText, Pause, PenLine, Play, ReceiptText, RotateCcw, ScanText } from "lucide-react";
import { freeReport } from "@/config/app";
import { Button } from "@/components/ui/button";
import { connectOrderMotion, type OrderMotion } from "./order-motion";
import styles from "./order-console.module.css";

const stages = [
  { label: "Paid", mark: ReceiptText, description: "Payment confirmed. The order is in the queue." },
  { label: "Starting", mark: Aperture, description: "Preparing the text for its first pass." },
  { label: "Reading", mark: ScanText, description: "Checking the writing one sentence at a time." },
  { label: "Writing up", mark: PenLine, description: "Assembling the findings into a report." },
  { label: "Ready", mark: FileCheck2, description: "The finished report is available in Orders." },
];
const orders = [
  { title: "Report 01", stage: 2 },
  { title: "Report 02", stage: 4 },
  { title: "Report 03", stage: 1 },
];
const week = [1, 2, 1, 0, 2, 1, 4];
const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const last = stages.length - 1;

// Only the contents move. The pointer and keyboard always hit the stationary outer control.
function positionLight(event: PointerEvent<HTMLElement>) {
  if (event.pointerType === "touch") return;
  const card = event.currentTarget;
  const rect = card.getBoundingClientRect();
  const x = Math.max(-1, Math.min(1, 2 * (event.clientX - rect.left) / rect.width - 1));
  const y = Math.max(-1, Math.min(1, 2 * (event.clientY - rect.top) / rect.height - 1));
  card.style.setProperty("--pitch", (-y * 3.5).toFixed(2) + "deg");
  card.style.setProperty("--yaw", (x * 4.5).toFixed(2) + "deg");
  card.style.setProperty("--glint", ((x + 1) * 50).toFixed(1) + "%");
  card.style.setProperty("--glint-y", ((y + 1) * 50).toFixed(1) + "%");
}

function StageField({ step, group, inspect, choose }: {
  step: number; group: string; inspect: (value: number | null) => void; choose: (value: number) => void;
}) {
  const fieldRef = useRef<HTMLDivElement>(null);
  const motionRef = useRef<OrderMotion | null>(null);
  const onInspect = useEffectEvent(inspect);
  const onChoose = useEffectEvent(choose);

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const motion = connectOrderMotion(field, { inspect: onInspect, choose: onChoose });
    motionRef.current = motion;
    return () => { motion.dispose(); motionRef.current = null; };
  }, []);

  useEffect(() => { motionRef.current?.setStep(step); }, [step]);

  return (
    <div ref={fieldRef} data-order-field="" className={styles.field}>
      <div data-order-surface="" className={styles.surface} aria-hidden="true">
        <div className={styles.glow} />
        <div className={styles.world} data-order-world="">
          <div className={styles.bench}>
            <div className={styles.rail}><span data-carriage="" /></div>
          </div>
          {stages.map((stage, index) => (
            <div className={styles.station} key={stage.label} style={{ "--slot": index } as CSSProperties}
              data-station="" data-current={step === index || undefined}>
              <span className={styles.origin} data-origin="" />
              <div className={styles.seat}><span className={styles.caustic} /></div>
              <div className={styles.shadow} />
              <div className={styles.innerPlate} data-suspension="" />
              <div className={styles.block} data-block="">
                <span className={styles.front} /><span className={styles.back} />
                <span className={styles.left} /><span className={styles.right} />
                <div className={styles.face}>
                  <stage.mark className={styles.mark} />
                  <span className={styles.engraving}>{String(index + 1).padStart(2, "0")}</span>
                  <span className={styles.fiducial} />
                  <span className={styles.sweep} />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      <fieldset className={styles.stops} aria-describedby={group + "-hint"}>
        <legend className="sr-only">Order stages</legend>
        {stages.map((stage, index) => (
          <label key={stage.label} data-stage-key={index} className={styles.stop}>
            <input type="radio" name={group} checked={step === index} onChange={() => choose(index)} />
            <span className="text-[11px]">{stage.label}</span>
          </label>
        ))}
      </fieldset>
    </div>
  );
}

export function OrderConsole() {
  const id = useId();
  const scene = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState(0);
  const [positions, setPositions] = useState(() => orders.map((order) => order.stage));
  const [inspecting, setInspecting] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const current = positions[selected];
  const visibleStage = inspecting ?? current;
  const ready = positions.filter((n) => n === last).length;
  const figures = [
    { label: "Free today", accessible: "Free report today", value: freeReport.dailyLimit },
    { label: "This week", accessible: "Reports this week", value: week.reduce((a, b) => a + b, 0) },
    { label: "Ready", accessible: "Reports ready", value: ready },
  ];

  function choose(index: number) {
    setPlaying(false);
    setPositions((previous) => previous.map((value, i) => i === selected ? index : value));
  }
  function selectOrder(index: number) {
    setPlaying(false);
    setInspecting(null);
    setSelected(index);
  }
  function togglePlayback() {
    setInspecting(null);
    if (current === last && !playing) choose(0);
    setPlaying(!playing);
  }

  useEffect(() => {
    const element = scene.current;
    if (!playing || !element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inView = false;
    function schedule() {
      clearTimeout(timer);
      if (!inView || document.hidden) return;
      timer = setTimeout(() => {
        const next = Math.min(current + 1, last);
        setPositions((previous) => previous.map((value, i) => i === selected ? next : value));
        if (next === last) setPlaying(false);
      }, 1700);
    }
    const observer = new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; schedule(); });
    observer.observe(element);
    document.addEventListener("visibilitychange", schedule);
    return () => { clearTimeout(timer); observer.disconnect(); document.removeEventListener("visibilitychange", schedule); };
  }, [playing, current, selected]);

  return (
    <div className={styles.layout} role="group" aria-label="Example order dashboard">
      <div className={styles.panelSlot}><article ref={scene} className={styles.instrument}>
        <header className={styles.instrumentHead}>
          <div><p className="font-mono text-[10px] uppercase tracking-[0.16em] text-accent">{current === last ? "Completed order" : "Order in progress"}</p>
            <h3 className="mt-1 text-[15px] font-medium">{orders[selected].title}</h3></div>
          <Button type="button" variant="secondary" size="sm" className={styles.play} onClick={togglePlayback}>
            {playing ? <Pause /> : current === last ? <RotateCcw /> : <Play />}
            {playing ? "Pause" : current === last ? "Replay" : "Play demo"}
          </Button>
        </header>
        <StageField step={current} group={id + "-stage"} inspect={setInspecting} choose={choose} />
        <div className={styles.stageFoot}>
          <div className={styles.stageReadout} key={visibleStage}>
            <h4 className="text-[20px] font-semibold tracking-tight">{stages[visibleStage].label}</h4>
            <p className="text-[11.5px] text-fg-muted">{stages[visibleStage].description}</p>
          </div>
          <span id={id + "-stage-hint"} className={styles.hint}><ArrowLeftRight aria-hidden="true" />Slide to explore</span>
        </div>
        <span role="status" className="sr-only">{orders[selected].title}, {stages[current].label}.</span>
      </article></div>

      <aside className={styles.side} aria-label="Report activity">
        <div className={styles.panelSlot}><div className={styles.overview}>
          <div className={styles.sideHeading}><h3 className="text-[15px] font-medium">Overview</h3><span className="text-[11.5px] text-fg-muted">64 credits</span></div>
          <div className={styles.figures}>
            {figures.map((metric, i) => (
              <button type="button" key={metric.label} className={styles.tile} aria-label={metric.accessible + ", " + metric.value}
                aria-expanded={detail === i} aria-controls={id + "-metric"} onPointerMove={positionLight}
                onClick={() => setDetail((previous) => previous === i ? null : i)}>
                <span className={styles.tileFace}>
                  <span className="text-[12px] text-fg-muted">{metric.label}</span>
                  <span className="mt-1.5 text-[26px] leading-none font-semibold tracking-tight tabular-nums">{metric.value}{i === 0 && <small className="text-[13px] font-normal tracking-normal text-fg-subtle"> / 1</small>}</span>
                  {i === 0 && <span aria-hidden="true" className={styles.allowance} />}
                  {i === 1 && <span aria-hidden="true" className={styles.week}>{week.map((n, day) => <i key={day} style={{ height: (3 + n * 2.4) + "px" }} />)}</span>}
                  {i === 2 && <span aria-hidden="true" className={styles.readyLine}><Check /></span>}
                </span>
              </button>
            ))}
          </div>
          <div className={styles.metricDetail} id={id + "-metric"} hidden={detail === null}>
            {detail === 0 && <p>One free report per day, up to {freeReport.maxChars.toLocaleString("en")} characters.</p>}
            {detail === 1 && <dl className={styles.weekDetail}>{days.map((day, i) => <div key={day}><dt>{day}</dt><dd>{week[i]}</dd></div>)}</dl>}
            {detail === 2 && <p>{ready ? orders.filter((_, i) => positions[i] === last).map((order) => order.title).join(" · ") : "No reports are ready yet."}</p>}
          </div>
        </div></div>
        <div className={styles.panelSlot}><div className={styles.recent}>
          <div className={styles.sideHeading}><h3 id={id + "-orders"} className="text-[15px] font-medium">Recent orders</h3></div>
          <fieldset className={styles.orders} aria-labelledby={id + "-orders"}>
            {orders.map((order, i) => (
              <label key={order.title} className={styles.order} onPointerMove={positionLight}>
                <input type="radio" aria-label={order.title} name={id + "-order"} checked={selected === i} onChange={() => selectOrder(i)} />
                <span className={styles.orderFace}>
                  <FileText className={styles.fileIcon} aria-hidden="true" />
                  <span className={styles.orderCopy}><span className="text-[13.5px]">{order.title}</span><small className="text-[11.5px] font-medium tracking-wide"><i data-ready={positions[i] === last || undefined}/>{stages[positions[i]].label}</small></span>
                  {selected === i ? <ArrowUpRight className={styles.arrow} aria-hidden="true" /> : <ChevronRight className={styles.arrow} aria-hidden="true" />}
                </span>
              </label>
            ))}
          </fieldset>
        </div></div>
      </aside>
    </div>
  );
}
