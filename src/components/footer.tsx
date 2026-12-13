import Link from "next/link";
import { links } from "@/data/site";
export function Footer() {
  return (
    <footer className="container">
      <Link className="logo" href="/" aria-label="Back to Vibe Code Philly home">
        <img src="/images/wordmark.png" alt="Vibe Code PHL" width="596" height="336" />
      </Link>
      <span>© 2026 Vibe Code Philly</span>
      <a className="social" target="_blank" rel="noopener" href={links.instagram}>
        <svg className="icon">
          <use href="#ig" />
        </svg>
        @vibecodephilly
      </a>
      <a href="#top" className="to-top">
        Back to top{" "}
        <svg className="icon up">
          <use href="#right" />
        </svg>
      </a>
    </footer>
  );
}
