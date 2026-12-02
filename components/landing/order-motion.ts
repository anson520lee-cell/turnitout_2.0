export interface OrderMotion {
  setStep(step: number): void;
  dispose(): void;
}

interface SceneEvents {
  inspect(step: number | null): void;
  choose(step: number): void;
}

const clamp = (n: number, from: number, to: number) => Math.max(from, Math.min(n, to));
const gaussian = (distance: number, width: number) => Math.exp(-distance * distance / (2 * width * width));

/** One frame loop for the glass, its suspension and the shared light. Sleep when all three settle. */
export function connectOrderMotion(field: HTMLDivElement, events: SceneEvents): OrderMotion {
  const surface = field.querySelector<HTMLElement>("[data-order-surface]")!;
  const world = field.querySelector<HTMLElement>("[data-order-world]")!;
  const stations = Array.from(field.querySelectorAll<HTMLElement>("[data-station]"));
  const origins = stations.map((s) => s.querySelector<HTMLElement>("[data-origin]")!);
  const keys = Array.from(field.querySelectorAll<HTMLElement>("[data-stage-key]"));
  const heights = stations.map(() => 0);
  const velocities = stations.map(() => 0);
  const suspension = stations.map(() => 0);
  const suspensionSpeed = stations.map(() => 0);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let selected = Math.max(0, stations.findIndex((s) => s.hasAttribute("data-current")));
  let aimed: number | null = null;
  let inspected: number | null = null;
  let frame = 0;
  let lastTime = 0;
  let visible = false;
  let appeared = false;
  let entrance = -Infinity;
  let scrollForce = 0;
  let scrollCenter = 0;
  let scrollY = window.scrollY;
  let centers: number[] = [];
  let surfaceTop = 0;
  let surfaceHeight = 1;
  let travel = 58;
  let desiredLook = 0;
  let look = 0;
  let desiredDepth = 0;
  let lookDepth = 0;
  let light = selected;
  let rail = selected;
  let contact: { id: number; x: number; y: number; vertical: boolean; sideways: boolean } | null = null;
  const listeners = new AbortController();
  const signal = listeners.signal;

  function measure() {
    const surfaceRect = surface.getBoundingClientRect();
    surfaceTop = surfaceRect.top;
    surfaceHeight = Math.max(1, surfaceRect.height);
    centers = origins.map((origin) => {
      const rect = origin.getBoundingClientRect();
      return rect.left + rect.width / 2;
    });
    travel = clamp(surfaceRect.width * .132, 40, 84);
  }

  function positionAt(clientX: number) {
    if (clientX <= centers[0]) return 0;
    for (let i = 1; i < centers.length; i++) {
      if (clientX <= centers[i]) {
        return i - 1 + (clientX - centers[i - 1]) / Math.max(1, centers[i] - centers[i - 1]);
      }
    }
    return stations.length - 1;
  }

  function wake() {
    if (!frame && visible && !document.hidden) {
      lastTime = performance.now();
      frame = requestAnimationFrame(draw);
    }
  }

  function aim(value: number | null, clientY?: number) {
    aimed = value;
    desiredLook = value === null ? 0 : value / (stations.length - 1) * 2 - 1;
    desiredDepth = clientY === undefined ? 0 : clamp((clientY - surfaceTop) / surfaceHeight * 2 - 1, -1, 1);
    const index = value === null ? null : Math.round(value);
    if (inspected !== index) {
      inspected = index;
      events.inspect(index);
      keys.forEach((key, i) => key.toggleAttribute("data-inspected", index === i));
    }
    wake();
  }

  function draw(now: number) {
    frame = 0;
    const dt = Math.min(0.042, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    const still = reduced.matches;
    const age = (now - entrance) / 1000;
    const arriving = !still && age < 1.35;
    scrollForce = still ? 0 : scrollForce * Math.exp(-dt * 4.7);
    const ease = 1 - Math.exp(-dt * 12);
    const lightTarget = aimed ?? selected;
    look = still ? 0 : look + (desiredLook - look) * ease;
    lookDepth = still ? 0 : lookDepth + (desiredDepth - lookDepth) * ease;
    light = still ? selected : light + (lightTarget - light) * ease;
    rail = still ? selected : rail + (selected - rail) * (1 - Math.exp(-dt * 9));
    surface.style.setProperty("--look", look.toFixed(3));
    surface.style.setProperty("--look-y", lookDepth.toFixed(3));
    world.style.setProperty("--beam", light.toFixed(3));
    world.style.setProperty("--rail-stop", rail.toFixed(3));
    let moving = arriving || scrollForce > .005 || (!still && (
      Math.abs(look - desiredLook) > .002 || Math.abs(lookDepth - desiredDepth) > .002 ||
      Math.abs(light - lightTarget) > .003 || Math.abs(rail - selected) > .003
    ));

    stations.forEach((station, index) => {
      const proximity = aimed === null ? 0 : gaussian(index - aimed, .63);
      const arrivalPhase = clamp((age - index * .085) / .85, 0, 1);
      const crest = arriving ? Math.sin(arrivalPhase * Math.PI) ** 2 : 0;
      const scrollLift = scrollForce * gaussian(index - scrollCenter, 1.05);
      const target = still ? (index === selected ? 3 : 0) :
        (index === selected ? travel * .19 : 0) + travel * (proximity * .94 + crest * .63 + scrollLift * .65);
      // Small substeps keep the return critically damped on both 30 Hz and 120 Hz screens.
      if (still) {
        heights[index] = target;
        velocities[index] = 0;
        suspension[index] = 0;
        suspensionSpeed[index] = 0;
      } else {
        const substeps = Math.ceil(dt / (1 / 120));
        const h = dt / substeps;
        for (let j = 0; j < substeps; j++) {
          velocities[index] += ((target - heights[index]) * 250 - velocities[index] * 25) * h;
          heights[index] += velocities[index] * h;
          // The mount catches the rising glass a moment later, then seats under it as it lands.
          suspensionSpeed[index] += ((heights[index] * .40 - suspension[index]) * 215 - suspensionSpeed[index] * 24) * h;
          suspension[index] += suspensionSpeed[index] * h;
        }
      }
      if (Math.abs(target - heights[index]) < .055 && Math.abs(velocities[index]) < .32) {
        heights[index] = target;
        velocities[index] = 0;
      } else moving = true;
      const rest = still ? 0 : heights[index] * .40;
      if (Math.abs(rest - suspension[index]) < .045 && Math.abs(suspensionSpeed[index]) < .3) {
        suspension[index] = rest;
        suspensionSpeed[index] = 0;
      } else moving = true;
      const depth = clamp(heights[index] / travel, 0, 1);
      station.style.setProperty("--lift", heights[index].toFixed(2) + "px");
      station.style.setProperty("--under-lift", clamp(suspension[index], 0, heights[index]).toFixed(2) + "px");
      station.style.setProperty("--energy", (still ? (index === (inspected ?? selected) ? .68 : 0) : depth).toFixed(3));
      station.style.setProperty("--lean", (still ? 0 : clamp(velocities[index] * -.022, -4.2, 4.2)).toFixed(2) + "deg");
    });
    if (moving && visible && !document.hidden) frame = requestAnimationFrame(draw);
  }

  function onScroll() {
    const y = window.scrollY;
    const difference = Math.abs(y - scrollY);
    scrollY = y;
    if (!visible || reduced.matches || !difference) return;
    const bounds = surface.getBoundingClientRect();
    surfaceTop = bounds.top;
    const fraction = clamp((innerHeight - bounds.top) / (innerHeight + bounds.height), 0, 1);
    scrollCenter = fraction * (stations.length + 1) - 1;
    scrollForce = Math.min(1, scrollForce + difference / 90);
    wake();
  }

  surface.addEventListener("pointerenter", (event) => {
    measure();
    if (event.pointerType !== "touch") aim(positionAt(event.clientX), event.clientY);
  }, { signal });
  surface.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    measure();
    contact = { id: event.pointerId, x: event.clientX, y: event.clientY, vertical: false, sideways: false };
    surface.setPointerCapture(event.pointerId);
    aim(positionAt(event.clientX), event.clientY);
  }, { signal });
  surface.addEventListener("pointermove", (event) => {
    if (!event.isPrimary || (event.pointerType === "touch" && !contact)) return;
    if (contact && event.pointerType !== "mouse") {
      const dx = Math.abs(event.clientX - contact.x);
      const dy = Math.abs(event.clientY - contact.y);
      if (!contact.sideways && dy > 8 && dy > dx * 1.25) contact.vertical = true;
      if (dx > 8 && dx > dy * 1.25) contact.sideways = true;
      if (contact.vertical) { aim(null); return; }
    }
    aim(positionAt(event.clientX), event.clientY);
  }, { signal });
  surface.addEventListener("pointerup", (event) => {
    if (!contact || contact.id !== event.pointerId) return;
    const r = surface.getBoundingClientRect();
    const inside = event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
    const apply = !contact.vertical && inside;
    contact = null;
    if (apply) events.choose(Math.round(positionAt(event.clientX)));
    if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId);
    if (event.pointerType !== "mouse" || !inside) aim(null);
  }, { signal });
  surface.addEventListener("pointerleave", () => { if (!contact) aim(null); }, { signal });
  surface.addEventListener("pointercancel", () => { contact = null; aim(null); }, { signal });
  surface.addEventListener("lostpointercapture", () => { if (contact) { contact = null; aim(null); } }, { signal });
  keys.forEach((key, i) => {
    key.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") aim(i); }, { signal });
    key.addEventListener("pointerleave", () => aim(null), { signal });
    key.addEventListener("focusin", () => { if (key.querySelector("input:focus-visible")) aim(i); }, { signal });
    key.addEventListener("focusout", () => aim(null), { signal });
  });

  window.addEventListener("scroll", onScroll, { passive: true, signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      cancelAnimationFrame(frame); frame = 0; contact = null; aim(null);
    } else wake();
  }, { signal });
  reduced.addEventListener("change", wake, { signal });
  const resize = new ResizeObserver(() => { measure(); wake(); });
  resize.observe(surface);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) {
      measure();
      if (!appeared) { appeared = true; entrance = performance.now(); }
      wake();
    } else {
      cancelAnimationFrame(frame); frame = 0; contact = null; aim(null); scrollForce = 0;
    }
  });
  visibility.observe(surface);

  return {
    setStep(step) {
      if (step === selected) return;
      stations[selected].removeAttribute("data-commit");
      selected = step;
      if (visible && !document.hidden && !reduced.matches) stations[step].setAttribute("data-commit", "");
      wake();
    },
    dispose() {
      listeners.abort();
      cancelAnimationFrame(frame);
      resize.disconnect();
      visibility.disconnect();
    },
  };
}
