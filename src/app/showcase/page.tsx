import Link from "next/link";
import type { Metadata } from "next";
import { SignupForm } from "@/components/form";
import { otherTool, stacks } from "@/data/site";
export const metadata: Metadata = {
  title: "Showcase",
  description: "Meet Philly’s AI builders and submit your own project.",
  alternates: { canonical: "/showcase" },
};
export default function Page() {
  return (
    <>
      <section data-page="showcase" className="subhero container">
        <div className="poster-copy">
          <p className="label">
            <i></i> Community showcase
          </p>
          <h1 aria-label="Built in Philly">
            <span>Built in</span>
            <img className="brush" src="/images/philly-type.webp" alt="Philly" width="2172" height="724" />
          </h1>
          <p className="standfirst">
            Explore the apps, agents, and experiments people are building with AI at Philly meetups.
          </p>
          <div className="poster-actions">
            <a className="pill pink lift" href="#submit">
              Submit a project{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </a>
            <a className="text-link" href="#projects">
              See the builds{" "}
              <svg className="icon down">
                <use href="#right" />
              </svg>
            </a>
          </div>
        </div>
        <div className="poster-art">
          <img
            fetchPriority="high"
            src="/images/show.webp"
            width="1376"
            height="1122"
            alt="A silver trophy topped with a hot pink star"
          />
        </div>
      </section>

      <section className="inverse builds" id="projects">
        <div className="container">
          <div className="section-heading">
            <h2>
              From our meetups
              <svg className="burst" aria-hidden="true">
                <use href="#rays" />
              </svg>
            </h2>
            <Link className="text-link" href="/events">
              Explore events{" "}
              <svg className="icon">
                <use href="#right" />
              </svg>
            </Link>
          </div>
          <div className="projects">
            <article>
              <div className="build-visual">
                <img
                  loading="lazy"
                  src="/events/e5-01.jpg"
                  alt="Philly builders at Time &amp; Peace Café after the June workshop"
                />
              </div>
              <span className="label">Workshop build &nbsp; / &nbsp; June 2026</span>
              <h3>Mapping Philly’s farmers markets</h3>
              <p>
                In one afternoon, the group turned Philadelphia’s farmers market listings into a working map. They
                used Codex to build the app and connected it to a live database with InsForge.
              </p>
              <a
                href="https://www.instagram.com/vibecodephilly/p/DZ2nAGrIeRK/"
                target="_blank"
                rel="noopener"
                className="text-link"
              >
                See the workshop{" "}
                <svg className="icon">
                  <use href="#out" />
                </svg>
              </a>
            </article>
            <article>
              <div className="build-visual">
                <img
                  loading="lazy"
                  src="/events/e3-04.jpg"
                  alt="The room at Task Up during the March build session"
                />
              </div>
              <span className="label">Work in progress &nbsp; / &nbsp; March 2026</span>
              <h3>A custom real estate CRM</h3>
              <p>
                A real estate wholesaler at our March session was spending $3,000 a year on contact management
                software. His project was to build a replacement around the way he works.
              </p>
              <a
                href="https://www.instagram.com/vibecodephilly/p/DWfHGwKFhNp/"
                target="_blank"
                rel="noopener"
                className="text-link"
              >
                Read the recap{" "}
                <svg className="icon">
                  <use href="#out" />
                </svg>
              </a>
            </article>
          </div>
        </div>
      </section>
      <section className="signup" id="submit" data-form="showcase">
        <div className="container">
          <div className="pitch">
            <span className="label">Submit a project</span>
            <h2>Show your work</h2>
            <p>
              Send a link and a few lines about what you built. We review every project before it goes up, credit the
              maker, and invite featured builders to demo.
            </p>
            <Link href="/events#speak" className="text-link">
              Pitch a live demo{" "}
              <svg className="icon">
                <use href="#right" />
              </svg>
            </Link>
          </div>
          <SignupForm
            kind="showcase"
            submit="Submit project"
            note="We review submissions before they go live."
            success={{
              title: "Project submitted",
              body: "Nice work. We'll take a look and let you know when it's up.",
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
                title: "The project",
                fields: [
                  {
                    name: "project",
                    label: "Project name",
                    type: "text",
                    required: true,
                    half: true,
                    placeholder: "What's it called?",
                  },
                  {
                    name: "url",
                    label: "Live link",
                    type: "url",
                    required: true,
                    half: true,
                    placeholder: "yourproject.com",
                  },
                  { name: "stack", label: "Built with", type: "chips", options: stacks, other: otherTool },
                  {
                    name: "description",
                    label: "What does it do?",
                    type: "textarea",
                    required: true,
                    max: 400,
                    placeholder: "One or two sentences.",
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
