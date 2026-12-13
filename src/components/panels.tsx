"use client";

import { useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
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
}: ComponentPropsWithoutRef<"button"> & { panel: "join" | "recap" | "soiree" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button {...props} data-open={panel} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {children}
      </button>
      {open && (
        <Dialog
          className={
            panel === "recap" ? "viewer recap-view" : panel === "join" ? "info join-info" : "info event-info"
          }
          onClose={() => setOpen(false)}
        >
          {panel === "join" ? (
            <Join />
          ) : panel === "soiree" ? (
            <Invitation />
          ) : (
            <>
              <h2 id="popup-title">Meetup recap</h2>
              <video
                controls
                autoPlay
                muted
                loop
                playsInline
                poster="/hero-poster.jpg"
                src="/hero.mp4"
                aria-label="Scenes from Vibe Code Philly’s meetups"
              />
            </>
          )}
        </Dialog>
      )}
    </>
  );
}
