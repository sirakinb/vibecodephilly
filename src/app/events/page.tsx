import type { Metadata } from "next";
import { SignupForm } from "@/components/form";
import { links, nextEvent } from "@/data/site";
import { Archive } from "@/components/archive";
import { PanelButton } from "@/components/panels";
export const metadata: Metadata = {
  title: "Events",
  description: "Find upcoming Philadelphia AI events, explore past meetups, or apply to speak.",
  alternates: { canonical: "/events" },
};
export default function Page() {
  return (
    <>
      <section data-page="events" className="subhero container event-hero">
        <div className="poster-copy">
          <p className="label">
            <i></i> Next event
          </p>
          <h1>
            <span>{nextEvent.headline}</span>
            <em>
              {nextEvent.accent}
              <svg className="rays" aria-hidden="true">
                <use href="#rays" />
              </svg>
            </em>
          </h1>
          <div className="show-details">
            <time dateTime={nextEvent.start}>
              <svg className="icon">
                <use href="#clock" />
              </svg>
              {nextEvent.day}, {nextEvent.date} <b>·</b> {nextEvent.time}
            </time>
            <a href={links.map} target="_blank" rel="noopener">
              <svg className="icon">
                <use href="#pin" />
              </svg>
              {nextEvent.venue}{" "}
              <svg className="icon">
                <use href="#out" />
              </svg>
            </a>
          </div>
          <div className="poster-actions">
            <a className="pill pink lift" href={links.rsvp} target="_blank" rel="noopener">
              RSVP on Partiful{" "}
              <svg className="icon">
                <use href="#out" />
              </svg>
            </a>
            <a className="text-link" download href={nextEvent.calendar}>
              <svg className="icon">
                <use href="#calendar" />
              </svg>
              Add to calendar
            </a>
          </div>
        </div>
        <PanelButton className="poster-art ornament" panel="soiree" aria-label={`View ${nextEvent.title} flyer`}>
          <img
            fetchPriority="high"
            src="/images/disco.webp"
            width="1402"
            height="1122"
            alt="Disco ball ornament over Center City"
          />
          <span className="flyer-flag">
            View flyer{" "}
            <svg className="icon">
              <use href="#out" />
            </svg>
          </span>
        </PanelButton>
      </section>
      <Archive />
      <section className="signup" id="speak" data-form="speak">
        <div className="container">
          <div className="pitch">
            <span className="label">Speak or demo</span>
            <h2>Take the mic</h2>
            <p>
              Walk us through your latest build in five minutes, give a short talk, or teach a workshop. First time
              speaking? We’ll help shape your session.
            </p>
            <figure className="print">
              <img loading="lazy" src="/events/e4-10.jpg" alt="A community member leading a session" />
            </figure>
          </div>
          <SignupForm
            kind="speak"
            submit="Send application"
            note="We'll follow up about dates."
            success={{
              title: "Application received",
              body: "Thanks for putting yourself out there. We'll reach out about a slot.",
            }}
            sections={[
              {
                title: "About you",
                fields: [
                  {
                    name: "name",
                    label: "Full name",
                    type: "text",
                    required: true,
                    half: true,
                    placeholder: "Jordan Smith",
                  },
                  {
                    name: "email",
                    label: "Email",
                    type: "email",
                    required: true,
                    half: true,
                    placeholder: "you@email.com",
                  },
                ],
              },
              {
                title: "Your session",
                fields: [
                  {
                    name: "format",
                    label: "Format",
                    type: "chips",
                    options: ["5 min demo", "10 to 15 min talk", "Workshop"],
                    single: true,
                    required: true,
                  },
                  {
                    name: "title",
                    label: "Working title",
                    type: "text",
                    required: true,
                    placeholder: "How I automated my entire inbox",
                  },
                  {
                    name: "pitch",
                    label: "What will people learn or see?",
                    type: "textarea",
                    required: true,
                    max: 500,
                    placeholder: "A few sentences is plenty.",
                  },
                  {
                    name: "link",
                    label: "Link",
                    type: "url",
                    placeholder: "Project, repo or video",
                    hint: "Helps us get a feel for it. Not required.",
                  },
                ],
              },
            ]}
          />
        </div>
      </section>
    </>
  );
}
