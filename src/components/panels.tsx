"use client";

import { useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { links, nextEvent } from "@/data/site";

export function Dialog({
  className,
  children,
  onClose,
  onStep,
}: {
  className: string;
  children: ReactNode;
  onClose: () => void;
  onStep?: (step: number) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  return createPortal(
    <dialog
      id="popup"
      className={className}
      aria-labelledby="popup-title"
      ref={(node) => {
        ref.current = node;
        if (node && !node.open) node.showModal();
      }}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
      onKeyDown={(e) => {
        if (e.target instanceof HTMLVideoElement) return;
        if (e.key === "ArrowRight") onStep?.(1);
        if (e.key === "ArrowLeft") onStep?.(-1);
      }}
    >
      <div className="dialog-inner">
        <button className="circle close" aria-label="Close dialog" onClick={() => ref.current?.close()}>
          <svg className="icon">
            <use href="#close" />
          </svg>
        </button>
        <div id="popup-body">{children}</div>
      </div>
    </dialog>,
    document.body,
  );
}

function Out() {
  return (
    <svg className="icon" aria-hidden="true">
      <use href="#out" />
    </svg>
  );
}

function Invitation() {
  return (
    <>
      <img className="panel-image flyer" src={nextEvent.image} alt={nextEvent.title + " invitation"} />
      <div className="panel-copy">
        <span className="label">Next event</span>
        <h2 id="popup-title">{nextEvent.title}</h2>
        <p>{nextEvent.subtitle}</p>
        <div className="when">
          {nextEvent.day}, {nextEvent.date}, {nextEvent.start.slice(0, 4)}
          <br />
          {nextEvent.time} ET
          <br />
          {nextEvent.venue}
          <br />
          {nextEvent.address}
        </div>
        <a className="pill pink lift" href={links.rsvp} target="_blank" rel="noopener">
          RSVP on Partiful <Out />
        </a>
        <a className="calendar-link" download href={nextEvent.calendar}>
          <svg className="icon">
            <use href="#calendar" />
          </svg>
          Add to calendar
        </a>
      </div>
    </>
  );
}

function Join() {
  return (
    <>
      <img className="panel-image" src="/events/e4-01.jpg" alt="The Vibe Code Philly meetup group" />
      <div className="panel-copy">
        <h2 id="popup-title">Join the community</h2>
        <p>Meet 200+ people building with AI in Philly. All skill levels are welcome.</p>
        <div className="join-options">
          <a href={links.rsvp} target="_blank" rel="noopener" className="choice">
            RSVP for the next event <Out />
          </a>
          <a href="/talent#join" className="choice" onClick={(e) => e.currentTarget.closest("dialog")?.close()}>
            Join the talent network{" "}
            <svg className="icon">
              <use href="#right" />
            </svg>
          </a>
          <a href={links.instagram} target="_blank" rel="noopener" className="choice">
            Follow on Instagram <Out />
          </a>
        </div>
      </div>
    </>
  );
}

export function PanelButton({
  panel,
  children,
  ...props
}: ComponentPropsWithoutRef<"button"> & { panel: "join" | "soiree" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button {...props} data-open={panel} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {children}
      </button>
      {open && (
        <Dialog className={panel === "join" ? "info join-info" : "info event-info"} onClose={() => setOpen(false)}>
          {panel === "join" ? <Join /> : <Invitation />}
        </Dialog>
      )}
    </>
  );
}

const clips = {
  portrait: { src: "/meetup-recap-phone.mp4", poster: "/meetup-recap-phone.jpg" },
  wide: { src: "/meetup-recap.mp4", poster: "/hero-poster.jpg" },
};

export function RecapButton({ children }: { children: ReactNode }) {
  const player = useRef<HTMLVideoElement>(null);
  const timeout = useRef<number | undefined>(undefined);
  const [cut, setCut] = useState<keyof typeof clips | null>(null);
  const [fallback, setFallback] = useState<"blocked" | "error" | null>(null);

  function play() {
    const video = player.current;
    if (!video) return;
    setFallback(null);
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => {
      if (player.current === video && !video.currentTime) setFallback("error");
    }, 8000);
    if (video.error) video.load();
    video.play().catch(() => {
      if (player.current !== video) return;
      window.clearTimeout(timeout.current);
      if (video.paused) setFallback(video.error ? "error" : "blocked");
    });
  }

  function open() {
    // Keep play() inside the tap that opens the dialog, including on iOS.
    const portrait = matchMedia("(max-width: 720px) and (orientation: portrait)").matches;
    flushSync(() => setCut(portrait ? "portrait" : "wide"));
    play();
  }

  return (
    <>
      <button type="button" className="recap" data-open="recap" aria-haspopup="dialog" onClick={open}>
        {children}
      </button>
      {cut && (
        <Dialog
          className={"viewer recap-view " + cut}
          onClose={() => {
            window.clearTimeout(timeout.current);
            setCut(null);
            setFallback(null);
          }}
        >
          <h2 id="popup-title">Meetup recap</h2>
          <div className="recap-frame">
            <video
              ref={player}
              controls
              muted
              loop
              playsInline
              preload="auto"
              {...clips[cut]}
              onPlaying={() => {
                window.clearTimeout(timeout.current);
                setFallback(null);
              }}
              onError={() => setFallback("error")}
              aria-label="Scenes from Vibe Code Philly’s meetups"
            />
            {fallback && (
              <div className="recap-recovery">
                {fallback === "error" && <span role="status">The video couldn’t load.</span>}
                <button type="button" className="pill pink" onClick={play}>
                  <svg className="icon" aria-hidden="true">
                    <use href="#play" />
                  </svg>
                  {fallback === "error" ? "Try again" : "Play recap"}
                </button>
                <a
                  href={fallback === "error" ? clips[cut === "portrait" ? "wide" : "portrait"].src : clips[cut].src}
                  target="_blank"
                  rel="noopener"
                >
                  Open video directly ↗
                </a>
              </div>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
