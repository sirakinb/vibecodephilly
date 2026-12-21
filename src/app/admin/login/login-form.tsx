"use client";

import { useActionState } from "react";
import { login } from "../actions";

export function LoginForm() {
  const [state, action, pending] = useActionState(login, null);
  return (
    <form className="entry" action={action}>
      <div>
        <h1>Door sign-in</h1>
        <p className="door-lede">Enter the passcode you were given for this event.</p>
      </div>
      <label className="field">
        Passcode
        <input name="passcode" type="password" required autoComplete="current-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={200} placeholder="vcp_…" />
      </label>
      {state?.message && (
        <p className="door-problem" role="alert">
          {state.message}
        </p>
      )}
      <button type="submit" className="pill pink lift door-go" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}{" "}
        <svg className="icon" aria-hidden="true">
          <use href="#right" />
        </svg>
      </button>
    </form>
  );
}
