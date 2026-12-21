import type { ReactNode } from "react";

// The frame around every door screen: the wordmark and nothing else. The site's own
// navigation and footer are hidden on these pages (see door.css).
export function DoorShell({ children }: { children: ReactNode }) {
  return (
    <div className="door-page door">
      <div className="door-top">
        <img src="/images/wordmark.png" alt="Vibe Code Philly" width="596" height="336" />
      </div>
      {children}
    </div>
  );
}
