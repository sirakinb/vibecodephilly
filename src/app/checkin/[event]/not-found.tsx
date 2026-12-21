import { DoorShell } from "./shell";
import "../../door.css";

export default function NotFound() {
  return (
    <DoorShell>
      <div className="entry door-card">
        <h1>This check-in link isn’t active</h1>
        <p className="door-lede">The host at the door can check you in. It only takes a second.</p>
      </div>
    </DoorShell>
  );
}
