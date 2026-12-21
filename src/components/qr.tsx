import { encode } from "uqr";

// A QR code drawn as one SVG path, so it stays sharp at any size and prints cleanly.
// Always black on white, with a quiet border, whatever it sits on.
export function Qr({ value, label }: { value: string; label: string }) {
  const { size, data } = encode(value, { ecc: "M", border: 3 });
  let d = "";
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (data[row][col]) d += `M${col} ${row}h1v1h-1z`;
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
