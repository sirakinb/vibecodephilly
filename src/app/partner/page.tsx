import type { Metadata } from "next";
import { SignupForm } from "@/components/form";
export const metadata: Metadata = {
  title: "Partner with us",
  description: "Host a Vibe Code Philly event, sponsor a workshop, or share tools with the community.",
  alternates: { canonical: "/partner" },
};
export default function Page() {
  return (
    <>
      <section data-page="partner" className="subhero container">
        <div className="poster-copy">
          <p className="label">
            <i></i> Community partners
          </p>
          <h1>
            <span>Partner</span>
            <em>
              With us
              <svg className="rays" aria-hidden="true">
                <use href="#rays" />
              </svg>
            </em>
          </h1>
          <p className="standfirst">
            Give Philly builders a place to meet, tools to try, or a chance to learn from your team.
          </p>
          <div className="poster-actions">
            <a className="pill pink lift" href="#contact">
              Get in touch{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </a>
            <a className="text-link" href="#ways">
              Ways to partner{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </a>
          </div>
        </div>
        <div className="poster-art">
          <img
            fetchPriority="high"
            src="/images/shake.webp"
            width="1402"
            height="1122"
            alt="A handshake beneath the Benjamin Franklin Bridge"
          />
        </div>
      </section>
      <section className="inverse ways" id="ways">
        <div className="container">
          <div>
            <h2>Ways to partner</h2>
            <div className="partner-list">
              <details open>
                <summary>Host a meetup</summary>
                <p>
                  Have a café, studio, or office with room for laptops? You provide the space and we’ll bring
                  speakers, a plan for the night, and the community.
                </p>
                <a className="text-link" href="#contact" data-interest="Hosting an event">
                  Offer a space{" "}
                  <svg className="icon">
                    <use href="#right" />
                  </svg>
                </a>
              </details>
              <details>
                <summary>Sponsor a session</summary>
                <p>
                  Cover food, support a build night, or offer credits. At our June workshop, InsForge credits helped
                  builders connect their app to a real database.
                </p>
                <a className="text-link" href="#contact" data-interest="Sponsoring">
                  Talk sponsorship{" "}
                  <svg className="icon">
                    <use href="#right" />
                  </svg>
                </a>
              </details>
              <details>
                <summary>Teach a workshop</summary>
                <p>
                  Bring a hands-on exercise to a meetup or co-host a session for your students, staff, or community.
                  We’ll work out the format together.
                </p>
                <a className="text-link" href="#contact" data-interest="Running a workshop">
                  Propose a workshop{" "}
                  <svg className="icon">
                    <use href="#right" />
                  </svg>
                </a>
              </details>
            </div>
          </div>
          <figure className="print">
            <img
              loading="lazy"
              src="/events/e4-01.jpg"
              alt="Vibe Code &amp; Sip attendees at Triple Bottom Brewing"
            />
            <figcaption>Vibe Code &amp; Sip &nbsp; / &nbsp; April 2026</figcaption>
          </figure>
        </div>
      </section>
      <section className="signup" id="contact" data-form="partner">
        <div className="container">
          <div className="pitch">
            <span className="label">Partner inquiries</span>
            <h2>Let’s talk</h2>
            <p>Tell us about your organization and what you have in mind. We usually reply within a few days.</p>
          </div>
          <SignupForm
            kind="partner"
            submit="Send message"
            note="We usually reply within a few days."
            success={{ title: "Message sent", body: "Thanks for reaching out. We'll be in touch soon." }}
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
                    placeholder: "you@company.com",
                  },
                  {
                    name: "org",
                    label: "Organization",
                    type: "text",
                    required: true,
                    half: true,
                    placeholder: "Company or group",
                  },
                  { name: "website", label: "Website", type: "url", half: true, placeholder: "company.com" },
                ],
              },
              {
                title: "The idea",
                fields: [
                  {
                    name: "type",
                    label: "Interested in",
                    type: "chips",
                    options: [
                      "Hosting an event",
                      "Sponsoring",
                      "Credits / perks",
                      "Running a workshop",
                      "Something else",
                    ],
                    other: "What do you have in mind?",
                  },
                  {
                    name: "details",
                    label: "Tell us more",
                    type: "textarea",
                    max: 800,
                    placeholder: "Dates, audience, what you'd like to do together.",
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
