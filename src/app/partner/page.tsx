import Link from "next/link";
import type { Metadata } from "next";
import { SignupForm } from "@/components/form";
import { CHALLENGE, HIRING } from "@/lib/submissions/schema";
const hiring = `type=${HIRING}`;
const challenge = `type=${CHALLENGE}`;
export const metadata: Metadata = {
  title: "Partner with us",
  description:
    "Host a Vibe Code Philly event, sponsor a workshop, find local AI talent, or bring a real-world challenge to the community.",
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
            Help us grow Philadelphia’s AI builder community. Host an event, sponsor a workshop, connect with local
            talent, or bring a real-world challenge for our community to solve.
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
              <details>
                <summary>Find AI talent</summary>
                <p>
                  Looking for someone to help you build, automate, or implement AI? Connect with local professionals
                  across development, design, marketing, operations and more.
                </p>
                <a className="text-link" href="#contact" data-interest={HIRING}>
                  Find talent{" "}
                  <svg className="icon">
                    <use href="#right" />
                  </svg>
                </a>
              </details>
              <details>
                <summary>Submit a challenge</summary>
                <p>
                  Have a business problem or community challenge that AI could help solve? Share it with us and
                  explore opportunities to collaborate with our builders.
                </p>
                <a className="text-link" href="#contact" data-interest={CHALLENGE}>
                  Submit a challenge{" "}
                  <svg className="icon">
                    <use href="#right" />
                  </svg>
                </a>
              </details>
            </div>
            <p className="crosslink">
              Interested in receiving opportunities yourself?{" "}
              <Link href="/talent" className="text-link">
                Join the Talent Network{" "}
                <svg className="icon">
                  <use href="#right" />
                </svg>
              </Link>
            </p>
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
            groups={{ [hiring]: "About the opportunity", [challenge]: "About the challenge" }}
            interests={{
              host: "Hosting an event",
              sponsor: "Sponsoring",
              workshop: "Running a workshop",
              talent: HIRING,
              challenge: CHALLENGE,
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
                      HIRING,
                      CHALLENGE,
                      "Something else",
                    ],
                    other: "What do you have in mind?",
                  },
                  {
                    name: "role_type",
                    label: "Opportunity type",
                    type: "chips",
                    options: ["Full-time", "Part-time", "Contract", "Freelance", "Internship", "Other"],
                    single: true,
                    required: true,
                    when: hiring,
                  },
                  {
                    name: "role_skills",
                    label: "Role or skills needed",
                    type: "text",
                    required: true,
                    placeholder: "Automation builder, designer, marketer",
                    when: hiring,
                  },
                  {
                    name: "role_description",
                    label: "Opportunity description",
                    type: "textarea",
                    required: true,
                    max: 600,
                    placeholder: "What the work is and who they would be working with.",
                    when: hiring,
                  },
                  {
                    name: "role_location",
                    label: "Location",
                    type: "chips",
                    options: ["Remote", "Hybrid", "On-site"],
                    single: true,
                    required: true,
                    when: hiring,
                  },
                  {
                    name: "role_pay",
                    label: "Compensation or budget range",
                    type: "text",
                    half: true,
                    placeholder: "$40 to $60 an hour",
                    when: hiring,
                  },
                  {
                    name: "role_start",
                    label: "Desired start date",
                    type: "text",
                    half: true,
                    placeholder: "February 2027",
                    when: hiring,
                  },
                  {
                    name: "role_link",
                    label: "Job posting URL",
                    type: "url",
                    placeholder: "company.com/careers/role",
                    when: hiring,
                  },
                  {
                    name: "challenge_title",
                    label: "Project or challenge title",
                    type: "text",
                    required: true,
                    placeholder: "Faster intake for our clinic",
                    when: challenge,
                  },
                  {
                    name: "challenge_problem",
                    label: "What problem are you trying to solve?",
                    type: "textarea",
                    required: true,
                    max: 600,
                    placeholder: "What is slow, costly or stuck today.",
                    when: challenge,
                  },
                  {
                    name: "challenge_outcome",
                    label: "What would a successful outcome look like?",
                    type: "textarea",
                    required: true,
                    max: 600,
                    placeholder: "What would be different if this were solved.",
                    when: challenge,
                  },
                  {
                    name: "challenge_engagement",
                    label: "Engagement type",
                    type: "chips",
                    options: ["Paid project", "Sponsored community challenge", "Volunteer opportunity", "Open to discussion"],
                    single: true,
                    required: true,
                    when: challenge,
                  },
                  {
                    name: "challenge_budget",
                    label: "Available budget",
                    type: "text",
                    half: true,
                    placeholder: "Up to $5,000",
                    when: challenge,
                  },
                  {
                    name: "challenge_timeline",
                    label: "Desired timeline",
                    type: "text",
                    half: true,
                    placeholder: "By the end of March",
                    when: challenge,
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
