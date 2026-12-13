"use client";

import Link from "next/link";
import { useRef, useState, type CSSProperties } from "react";
import { events, type Album, type Gallery } from "@/data/site";
import { Dialog } from "./panels";

const pad = (n: number) => String(n).padStart(2, "0");
function Icon({ name, extra = "" }: { name: string; extra?: string }) {
  return (
    <svg className={"icon " + extra} aria-hidden="true">
      <use href={"#" + name} />
    </svg>
  );
}

function Viewer({ album, close }: { album: Gallery; close: () => void }) {
  const [index, setIndex] = useState(0);
  const start = useRef<{ clientX: number; clientY: number } | null>(null);
  const count = album.frames.length;
  const step = (n: number) => setIndex((i) => (i + n + count) % count);
  const src = `/events/e${album.id}-${pad(album.frames[index])}`;
  const caption = `${album.title}, ${album.date}, ${album.clips ? "clip" : "photo"} ${index + 1}`;
  return (
    <Dialog className="viewer gallery" onClose={close} onStep={step}>
      <h2 id="popup-title">{album.title}</h2>
      <div
        className="media"
        onTouchStart={(e) => {
          start.current = e.touches[0];
        }}
        onTouchEnd={(e) => {
          if (!start.current) return;
          const end = e.changedTouches[0];
          const dx = start.current.clientX - end.clientX;
          const dy = start.current.clientY - end.clientY;
          if (Math.abs(dx) > Math.max(50, Math.abs(dy))) step(Math.sign(dx));
          start.current = null;
        }}
      >
        {album.clips ? (
          <video
            key={src}
            muted
            controls
            autoPlay
            loop
            playsInline
            poster={src + ".jpg"}
            src={src + ".mp4"}
            aria-label={caption}
          />
        ) : (
          <img src={src + ".jpg"} alt={caption} />
        )}
      </div>
      <div className="gallery-controls">
        <a
          className="album-post"
          href={album.post}
          target="_blank"
          rel="noopener"
          aria-label="See the original event on Instagram"
        >
          <Icon name="ig" />
          <span>Event post</span>
        </a>
        <button className="circle prev-frame" aria-label="Previous slide" onClick={() => step(-1)}>
          <Icon name="right" extra="back" />
        </button>
        <span className="position label" aria-live="polite">
          {pad(index + 1)} / {pad(count)}
        </span>
        <button className="circle next-frame" aria-label="Next slide" onClick={() => step(1)}>
          <Icon name="right" />
        </button>
      </div>
    </Dialog>
  );
}

function Card({ album, compact, hidden }: { album: Album; compact: boolean; hidden: boolean }) {
  const [open, setOpen] = useState(false);
  const flyer = "poster" in album;
  const label = flyer ? (album.id === "govjam" ? "Community" : "Meetup") : "Event " + pad(album.id);
  return (
    <>
      <button
        className="album"
        id={"event-" + album.id}
        hidden={hidden}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        aria-label={`View ${album.title}, ${album.date}`}
      >
        <span className="cover">
          {flyer ? (
            <span className="flyer-cover" style={{ "--poster": `url("${album.poster}")` } as CSSProperties}>
              <img src={album.poster} loading="lazy" alt="" />
            </span>
          ) : (
            album.frames
              .slice(0, album.clips ? 3 : 1)
              .map((frame) => (
                <img key={frame} src={`/images/e${album.id}-${pad(frame)}-cover.webp`} loading="lazy" alt="" />
              ))
          )}
          <span className="count">
            {flyer ? (
              "Flyer"
            ) : (
              <>
                <Icon name={album.clips ? "play" : "photos"} />
                {pad(album.frames.length)}
              </>
            )}
          </span>
        </span>
        <span className="caption">
          <span className="label">
            {label} <i /> {album.date}
          </span>
          <strong>{album.title}</strong>
          {!compact && <span className="venue">{album.venue}</span>}
          <Icon name="out" />
        </span>
      </button>
      {open &&
        (flyer ? (
          <Dialog className="info event-info" onClose={() => setOpen(false)}>
            <img src={album.poster} className="panel-image flyer" alt={album.title + " flyer"} />
            <div className="panel-copy">
              <span className="label">{album.date}</span>
              <h2 id="popup-title">{album.title}</h2>
              <p>{album.summary}</p>
              <a href={album.post} target="_blank" rel="noopener" className="pill pink lift">
                View on Instagram <Icon name="out" />
              </a>
            </div>
          </Dialog>
        ) : (
          <Viewer album={album} close={() => setOpen(false)} />
        ))}
    </>
  );
}

export function Archive({ compact = false }: { compact?: boolean }) {
  const track = useRef<HTMLDivElement>(null);
  const [year, setYear] = useState("");
  const years = Array.from(new Set(events.map((event) => event.date.slice(-4))));
  const cards = events
    .filter((event) => !compact || "frames" in event)
    .map((album) => <Card key={album.id} album={album} compact={compact} hidden={!album.date.endsWith(year)} />);
  function scroll(step: number) {
    const row = track.current;
    if (!row || row.children.length < 2) return;
    const stride = row.children[1].getBoundingClientRect().left - row.children[0].getBoundingClientRect().left;
    const end = row.scrollWidth - row.clientWidth;
    let left = stride * (Math.round(row.scrollLeft / stride) + step);
    if (step === 1 && row.scrollLeft >= end - 2) left = 0;
    if (step === -1 && row.scrollLeft < 2) left = end;
    row.scrollTo({ left, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  const heading = (
    <h2 id="archive-title">
      Past events
      <svg className="burst" aria-hidden="true">
        <use href="#rays" />
      </svg>
    </h2>
  );
  if (compact)
    return (
      <section id="archive" className="archive container" aria-labelledby="archive-title">
        <div className="section-heading">
          {heading}
          <div className="pagination">
            <Link className="all-events" href="/events#archive">
              All events <Icon name="out" />
            </Link>
            <button aria-label="Previous events" className="circle previous" onClick={() => scroll(-1)}>
              <Icon name="right" extra="back" />
            </button>
            <button aria-label="Next events" className="circle next" onClick={() => scroll(1)}>
              <Icon name="right" />
            </button>
          </div>
        </div>
        <div ref={track} className="event-track" tabIndex={0} role="region" aria-label="Past event albums">
          {cards}
        </div>
      </section>
    );
  return (
    <section className="inverse history" id="archive" aria-labelledby="archive-title">
      <div className="container">
        <div className="section-heading">
          {heading}
          <div className="filters" role="group" aria-label="Filter events by year">
            {["", ...years].map((y) => (
              <button key={y} data-year={y} aria-pressed={year === y} onClick={() => setYear(y)}>
                {y || "All"}
              </button>
            ))}
          </div>
        </div>
        <div className="event-grid" aria-live="polite">
          {cards}
        </div>
      </div>
    </section>
  );
}
