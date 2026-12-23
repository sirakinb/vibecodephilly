import Link from "next/link";
import type { Metadata } from "next";
import { links, nextEvent } from "@/data/site";
import { Archive } from "@/components/archive";
import { PanelButton, RecapButton } from "@/components/panels";
import { Screen } from "@/components/screen";
export const metadata: Metadata = { alternates: { canonical: "/" } };
export default function Page() {
  return (
    <>
      <section className="hero container" aria-label="Vibe Code Philly">
        <div className="intro">
          <h1 aria-label="Vibe Code Philly">
            <span className="headline">Vibe Code</span>
            <img
              className="brush"
              src="/images/philly-type.webp"
              width="2172"
              height="724"
              alt="Philly"
              fetchPriority="high"
            />
            <svg aria-hidden="true" className="rays">
              <use href="#rays" />
            </svg>
          </h1>
          <p className="lead">
            <strong>Building Philadelphia’s AI-powered future.</strong>
            <br /> Vibe Code Philly brings together builders, entrepreneurs, professionals and organizations to learn,
            create and unlock new opportunities through AI.
          </p>
          <div className="actions">
            <Link href="/events" className="pill pink lift">
              Explore events{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </Link>
            <RecapButton>
              <span className="circle">
                <svg className="icon">
                  <use href="#play" />
                </svg>
              </span>
              Watch recap
            </RecapButton>
          </div>
          <div className="members">
            <div className="faces" aria-hidden="true">
              <img src="/images/e4-05.webp" alt="" />
              <img src="/images/e4-06.webp" alt="" />
              <img src="/images/e4-08.webp" alt="" />
              <img src="/images/e1-17.webp" alt="" />
            </div>
            <span>
              <b>200+</b> community members
            </span>
          </div>
        </div>
        <div className="collage">
          <img
            className="mac"
            src="/images/philly-mac.webp"
            alt="A smiling pixel computer flanked by Philadelphia City Hall and One Liberty Place"
            width="1402"
            height="1122"
            fetchPriority="high"
          />
          <Screen>
            <svg viewBox="0 0 1402 1122" aria-hidden="true" className="screen-fx">
              <g transform="matrix(1 .137 -.17 1 593 345)">
                <g className="blink">
                  <path fill="#090909" d="M-6-6H150V81H-6z" />
                  <path fill="currentColor" d="M-1 45h33v12H-1zm108 0h33v12h-33z" />
                </g>
                <g className="hearts">
                  <path fill="#090909" d="M-30-19H183V91H-30z" />
                  <path
                    id="heart"
                    fill="currentColor"
                    d="M-23 4h13V-9h26V4h13V-9h26V4h13v39H55v13H42v13H29v13H16V69H3V56h-13V43h-13Z"
                  />
                  <use href="#heart" x="107" />
                </g>
              </g>
            </svg>
            <svg className="pixel-pointer" viewBox="0 0 30 36" aria-hidden="true">
              <path
                d="M1 1h4v3h4v3h4v3h4v3h4v3h4v3h3v3h-11l5 10-7 3-5-11-9 7Z"
                fill="white"
                stroke="#111318"
                strokeWidth="2.3"
                strokeLinejoin="miter"
              />
            </svg>
          </Screen>
        </div>
      </section>
      <section className="upcoming" id="events" aria-label="Next event">
        <div className="container event-line">
          <PanelButton className="event-identity" panel="soiree" aria-label={`View ${nextEvent.title} details`}>
            <span className="date-tile">
              <span>{nextEvent.date.split(" ")[0]}</span>
              {nextEvent.date.split(" ")[1]}
            </span>
            <span className="event-name">
              <span className="label">
                <i></i>Next event
              </span>
              <strong>{nextEvent.title}</strong>
            </span>
          </PanelButton>
          <div className="details">
            <time dateTime={nextEvent.start}>
              <svg className="icon">
                <use href="#clock" />
              </svg>
              {nextEvent.day.slice(0, 3)}, {nextEvent.date} <span>·</span> {nextEvent.time}
            </time>
            <a href={links.map} target="_blank" rel="noopener">
              <svg className="icon">
                <use href="#pin" />
              </svg>
              {nextEvent.venue}
            </a>
          </div>
          <a className="pill light" href={links.rsvp} target="_blank" rel="noopener">
            RSVP on Partiful{" "}
            <svg className="icon">
              <use href="#out" />
            </svg>
          </a>
        </div>
      </section>

      <Archive compact />

      <section className="involve" id="involve" aria-labelledby="involve-title">
        <div className="container involve-layout">
          <div className="photo-stack">
            <div className="photo print-one">
              <img
                loading="lazy"
                src="/events/e1-05.jpg"
                alt="Two attendees trading ideas at the first Philly meetup"
              />
            </div>
            <div className="photo print-two">
              <img loading="lazy" src="/events/e4-01.jpg" alt="Group photo from Vibe Code Philly in April 2026" />
            </div>
            <svg aria-hidden="true" className="spark">
              <use href="#spark" />
            </svg>
            <svg aria-hidden="true" className="spark small">
              <use href="#spark" />
            </svg>
            <svg className="stamp" aria-hidden="true" viewBox="0 0 134 134">
              <circle cx="67" cy="67" r="64" fill="#f8f7f1" stroke="currentColor" strokeWidth="3" />
              <path id="ring" d="M67 67m-44 0a44 44 0 1 1 88 0a44 44 0 1 1-88 0" fill="none" />
              <text textLength="272">
                <textPath href="#ring">MADE IN PHILLY ★ MADE IN PHILLY ★ </textPath>
              </text>
              <g fill="currentColor">
                <path d="M48 42h10v19H48zm27 0h10v19H75zM36 70h10v10H36zm10 10h10v9H46zm10 9h22v9H56zm22-9h10v9H78zm10-10h10v10H88z" />
              </g>
            </svg>
          </div>
          <div className="opportunities">
            <h2 id="involve-title">Get involved</h2>
            <Link href="/talent">
              Join the talent network{" "}
              <svg className="icon">
                <use href="#out" />
              </svg>
            </Link>
            <Link href="/showcase">
              Showcase a project{" "}
              <svg className="icon">
                <use href="#out" />
              </svg>
            </Link>
            <Link href="/events#speak">
              Speak or demo{" "}
              <svg className="icon">
                <use href="#out" />
              </svg>
            </Link>
            <Link href="/partner">
              Partner with us{" "}
              <svg className="icon">
                <use href="#out" />
              </svg>
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
