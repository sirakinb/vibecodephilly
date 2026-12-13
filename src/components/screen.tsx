"use client";

import { useRef, useEffect, type ReactNode } from "react";

export function Screen({ children }: { children: ReactNode }) {
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  function smile(screen: HTMLButtonElement) {
    window.clearTimeout(timer.current);
    screen.classList.add("love");
    timer.current = window.setTimeout(() => screen.classList.remove("love"), 2200);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (let i = 0; i < 7; i++) {
      const heart = document.createElement("span");
      heart.className = "tiny-heart";
      screen.append(heart);
      const tilt = (i - 3) * 14;
      const pop = heart.animate(
        [
          { transform: "translate(-50%, -50%) scale(0.2)", opacity: 0 },
          { opacity: 1, offset: 0.14 },
          { opacity: 1, offset: 0.65 },
          {
            transform: `rotate(${tilt}deg) translateY(-${8 + Math.random() * 6}em) scale(${0.75 + Math.random()})`,
            opacity: 0,
          },
        ],
        { duration: 800, delay: i * 42, easing: "ease-out", fill: "both" },
      );
      pop.onfinish = () => heart.remove();
    }
  }
  return (
    <button
      className="screen"
      type="button"
      aria-label="Make the computer smile"
      onClick={(e) => smile(e.currentTarget)}
    >
      {children}
    </button>
  );
}
