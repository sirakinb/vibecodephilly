import type { Viewport } from "next";

// The portal is used on phones and iPads at the door. Letting the page reach the edges of the
// screen is what makes env(safe-area-inset-*) report the notch and the home indicator,
// so the bars in door.css and crm.css can keep clear of them.
export const viewport: Viewport = { themeColor: "#f8f7f1", viewportFit: "cover" };

export default function Layout({ children }: LayoutProps<"/admin">) {
  return children;
}
