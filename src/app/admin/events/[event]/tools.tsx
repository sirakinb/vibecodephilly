"use client";

import { useState } from "react";

export function CopyLink({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="pill desk-small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        } catch {
          // No clipboard access: the link is on screen to copy by hand.
        }
      }}
    >
      <span role="status">{copied ? "Copied" : "Copy link"}</span>
    </button>
  );
}

export function PrintButton() {
  return (
    <button type="button" className="pill pink lift" onClick={() => window.print()}>
      Print this sign
    </button>
  );
}
