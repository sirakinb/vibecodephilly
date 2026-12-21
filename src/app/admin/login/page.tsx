import type { Metadata } from "next";
import Link from "next/link";
import { currentSession } from "@/lib/admin/auth";
import { AdminShell } from "../shell";
import { LoginForm } from "./login-form";
import "../../door.css";

export const metadata: Metadata = { title: "Sign in", robots: { index: false, follow: false } };

export default async function Page() {
  const session = await currentSession();
  return (
    <AdminShell bare>
      <div className="desk-narrow">
        <LoginForm />
        {session && (
          <p className="desk-aside">
            Signed in as {session.label}.{" "}
            <Link href={session.role === "event" && session.event ? `/admin/events/${session.event}` : "/admin"}>Back to the door</Link>
          </p>
        )}
      </div>
    </AdminShell>
  );
}
