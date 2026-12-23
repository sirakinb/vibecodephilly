import Link from "next/link";
import type { Metadata } from "next";
import { SignupForm } from "@/components/form";
import { otherTool, tools } from "@/data/site";
const skills = [
  "Development",
  "Design",
  "Marketing",
  "Sales",
  "Operations",
  "Product",
  "Content / creative",
  "Data / analytics",
  "Other",
];
export const metadata: Metadata = {
  title: "Talent network",
  description: "Find collaborators and opportunities with the Vibe Code Philly talent network.",
  alternates: { canonical: "/talent" },
};
export default function Page() {
  return (
    <>
      <section data-page="talent" className="subhero container">
        <div className="poster-copy">
          <p className="label">
            <i></i> Free to join
          </p>
          <h1>
            <span>Talent</span>
            <em>
              Network
              <svg className="rays" aria-hidden="true">
                <use href="#rays" />
              </svg>
            </em>
          </h1>
          <p className="standfirst">
            Find a collaborator, meet a co-founder, or get introduced to an opportunity that fits your interests.
          </p>
          <div className="poster-actions">
            <a href="#join" className="pill pink lift">
              Join the network{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </a>
            <a href="#how" className="text-link">
              How it works{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </a>
          </div>
        </div>
        <div className="poster-art">
          <img
            fetchPriority="high"
            src="/images/phone.webp"
            width="1376"
            height="1122"
            alt="A ringing pink telephone with a pixel smile"
          />
        </div>
      </section>
      <section className="inverse steps" id="how">
        <div className="container">
          <h2>
            How it works
            <svg className="burst" aria-hidden="true">
              <use href="#rays" />
            </svg>
          </h2>
          <ol>
            <li>
              <span className="label">01</span>
              <h3>Tell us what you do</h3>
              <p>
                Share your skills and what you’d like to work on. Designers, developers, operators, marketers, and
                first-time builders are all welcome.
              </p>
            </li>
            <li>
              <span className="label">02</span>
              <h3>Meet the community</h3>
              <p>
                Come to a build session, bring a problem, or show us your work. Meet the people behind the projects
                and try tools from our partners.
              </p>
              <Link href="/events" className="text-link">
                Find an event{" "}
                <svg className="icon">
                  <use href="#right" />
                </svg>
              </Link>
            </li>
            <li>
              <span className="label">03</span>
              <h3>Get introduced</h3>
              <p>
                We reach out when a job, contract, or collaboration fits your profile. You decide whether to make the
                introduction.
              </p>
            </li>
          </ol>
        </div>
      </section>
      <section className="signup" id="join" data-form="talent">
        <div className="container">
          <div className="pitch">
            <span className="label">Join the network</span>
            <h2>Your profile</h2>
            <p>
              Give us a couple of minutes and a sense of what you’re looking for. We read every profile and ask before
              sharing your information.
            </p>
            <figure className="print">
              <img loading="lazy" src="/events/e1-13.jpg" alt="Two attendees working on a laptop together" />
            </figure>
          </div>
          <SignupForm
            kind="talent"
            submit="Join the network"
            note="We'll never share your info without asking."
            success={{
              title: "Welcome to the network",
              body: "We'll be in touch. In the meantime, come say hi at the next event.",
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
                  {
                    name: "linkedin",
                    label: "LinkedIn",
                    type: "url",
                    half: true,
                    placeholder: "linkedin.com/in/you",
                  },
                  {
                    name: "portfolio",
                    label: "Portfolio or website",
                    type: "url",
                    half: true,
                    placeholder: "yoursite.com",
                    hint: "Anywhere we can see your work.",
                  },
                ],
              },
              {
                title: "Your skills",
                fields: [
                  {
                    name: "skills",
                    label: "What are you best at?",
                    type: "chips",
                    options: skills,
                    required: true,
                    other: "Another skill",
                  },
                  {
                    name: "level",
                    label: "Experience",
                    type: "chips",
                    options: ["Just starting", "A few years", "Seasoned"],
                    single: true,
                  },
                  { name: "tools", label: "AI tools you use", type: "chips", options: tools, other: otherTool },
                ],
              },
              {
                title: "What you're looking for",
                fields: [
                  {
                    name: "looking",
                    label: "Open to",
                    type: "chips",
                    options: [
                      "Full-time roles",
                      "Freelance",
                      "Co-founders",
                      "Collaborators",
                      "Mentorship",
                      "Community",
                    ],
                  },
                  {
                    name: "about",
                    label: "Anything else we should know?",
                    type: "textarea",
                    max: 500,
                    placeholder: "What you do, what you're working on, what you'd like help with.",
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
