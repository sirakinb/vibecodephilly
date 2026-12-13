"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { links } from "@/data/site";
import { PanelButton } from "./panels";

export function Nav() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const header = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!header.current?.contains(event.target as Node)) setOpen(false);
    }
    const query = window.matchMedia("(min-width:821px)");
    const dismiss = () => setOpen(false);
    query.addEventListener("change", dismiss);
    document.addEventListener("pointerdown", outside);
    return () => {
      query.removeEventListener("change", dismiss);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);
  return (
    <header
      ref={header}
      className="masthead"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          setOpen(false);
          toggle.current?.focus();
        }
      }}
    >
      <div className="container masthead-inner">
        <Link href="/" aria-label="Vibe Code Philly home" className="logo" onClick={() => setOpen(false)}>
          <img src="/images/wordmark.png" alt="Vibe Code PHL" width="596" height="336" />
        </Link>
        <nav className={open ? "open" : ""} id="navigation" aria-label="Main">
          {["Events", "Showcase", "Talent", "Partner"].map((label) => {
            const href = "/" + label.toLowerCase();
            return (
              <Link
                key={href}
                href={href}
                aria-current={pathname === href ? "page" : undefined}
                onClick={() => setOpen(false)}
              >
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="nav-actions">
          <a
            className="instagram"
            aria-label="Instagram @vibecodephilly"
            href={links.instagram}
            target="_blank"
            rel="noopener"
          >
            <svg className="icon">
              <use href="#ig" />
            </svg>
          </a>
          <PanelButton className="pill dark join" panel="join">
            Join community{" "}
            <svg className="icon">
              <use href="#out" />
            </svg>
          </PanelButton>
          <button
            ref={toggle}
            className="menu"
            aria-expanded={open}
            aria-label={open ? "Close menu" : "Open menu"}
            aria-controls="navigation"
            onClick={(e) => {
              setOpen(!open);
              if (!open && !e.detail)
                requestAnimationFrame(() => header.current?.querySelector<HTMLElement>("nav a")?.focus());
            }}
          >
            <span />
            <span />
          </button>
        </div>
      </div>
    </header>
  );
}
