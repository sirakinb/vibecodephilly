import type { Metadata, Viewport } from "next";
import { Nav } from "@/components/nav";
import { Footer } from "@/components/footer";
import "./globals.css";
import "./pages.css";

export const viewport: Viewport = { themeColor: "#f8f7f1" };
export const metadata: Metadata = {
  metadataBase: new URL("https://vibecodephl.com"),
  title: { default: "Vibe Code Philly — Philadelphia’s AI builder community", template: "%s — Vibe Code Philly" },
  description:
    "Building Philadelphia’s AI-powered future. Vibe Code Philly brings together builders, entrepreneurs, professionals and organizations to learn, create and unlock new opportunities through AI.",
  openGraph: { images: [{ url: "/images/philly-mac.webp", alt: "Vibe Code Philly" }], siteName: "Vibe Code Philly" },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" data-scroll-behavior="smooth">
      <head>
        <link rel="preload" href="/fonts/anton.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="preload" href="/fonts/dm-sans.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body id="top">
        <svg className="symbols" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <symbol id="out" viewBox="0 0 24 24">
            <path d="M5 19 19 5M5.5 5H19v13.5" />
          </symbol>
          <symbol id="right" viewBox="0 0 24 24">
            <path d="M2.5 12h19M13 3.5l8.5 8.5-8.5 8.5" />
          </symbol>
          <symbol id="ig" viewBox="0 0 24 24">
            <rect x="2.5" y="2.5" width="19" height="19" rx="5.6" />
            <circle cx="12" cy="12" r="4.5" />
            <circle cx="17.8" cy="6.3" r="1.3" fill="currentColor" stroke="none" />
          </symbol>
          <symbol id="close" viewBox="0 0 24 24">
            <path d="m5 5 14 14M5 19 19 5" />
          </symbol>
          <symbol id="clock" viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="9.5" />
            <path d="M12 6.5V12l4 2.5" />
          </symbol>
          <symbol id="pin" viewBox="0 0 24 24">
            <path d="M20 10c0 6.2-8 12-8 12s-8-5.8-8-12a8 8 0 1 1 16 0Z" />
            <circle cx="12" cy="10" r="2.8" />
          </symbol>
          <symbol id="play" viewBox="0 0 24 24">
            <path
              d="M6.5 4.9a1.5 1.5 0 0 1 2.3-1.3l11.1 7.1a1.5 1.5 0 0 1 0 2.6L8.8 20.4a1.5 1.5 0 0 1-2.3-1.3Z"
              fill="currentColor"
              stroke="none"
            />
          </symbol>
          <symbol id="rays" viewBox="0 0 76 72" fill="currentColor" stroke="none">
            <path d="M7 39 15 3Q16 0 22 2t4 6L12 41Q9 46 7 39Zm17 11L55 18q5-4 8 1t-2 8L28 54q-5 3-4-4Zm10 14L70 52q5-1 5 4t-4 6l-36 7q-7-1-1-5Z" />
          </symbol>
          <symbol id="spark" viewBox="0 0 60 60" fill="currentColor" stroke="none">
            <path d="M30 0c3 21 9 27 30 30-21 3-27 10-30 30C27 40 20 33 0 30 20 27 27 21 30 0Z" />
          </symbol>
          <symbol id="calendar" viewBox="0 0 24 24">
            <rect x="3" y="5" width="18" height="16" rx="2" />
            <path d="M7 3v4m10-4v4M3 10h18M12 13v5m-2.5-2.5h5" />
          </symbol>
          <symbol id="photos" viewBox="0 0 24 24">
            <rect x="7" y="3" width="14" height="14" rx="2" />
            <path d="M3 7v12a2 2 0 0 0 2 2h12" />
          </symbol>
          <filter id="pink-ink" x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values="0 0 0 0 .996  0 0 0 0 .161  0 0 0 0 .420  0 -1.15 0 1.136 0" />
          </filter>
          <filter id="ink" x="-3%" y="-4%" width="106%" height="108%" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.61" numOctaves="3" result="texture" />
            <feDisplacementMap
              in="SourceGraphic"
              in2="texture"
              scale="2.2"
              xChannelSelector="R"
              yChannelSelector="G"
              result="printed"
            />
            <feColorMatrix
              in="texture"
              type="matrix"
              values="0 0 0 0 .95  0 0 0 0 .93  0 0 0 0 .88  3.8 0 0 0 -2.57"
              result="dust"
            />
            <feComposite in="dust" in2="printed" operator="atop" />
          </filter>
        </svg>
        <a className="skip" href="#main">
          Skip to content
        </a>

        <Nav />
        <main id="main">{children}</main>
        <Footer />
      </body>
    </html>
  );
}
