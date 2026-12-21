// Loaded before every test file (see the "test" script in package.json).
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Node runs the TypeScript sources directly. It only needs help with the two things
// the Next.js build normally resolves: the "@/" alias and imports without an extension.
const src = new URL("../src/", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    let target;
    if (specifier.startsWith("@/")) target = new URL(specifier.slice(2), src).href;
    else if (specifier.startsWith(".") && context.parentURL) target = new URL(specifier, context.parentURL).href;
    else return nextResolve(specifier, context);

    for (const ext of ["", ".ts", ".tsx"]) {
      const candidate = target + ext;
      if (/\.[cm]?[jt]sx?$|\.json$/.test(candidate) && existsSync(fileURLToPath(candidate))) return nextResolve(candidate, context);
    }
    return nextResolve(specifier, context);
  },
});

// No test may reach a real service. Tests that expect network calls install a fake.
globalThis.fetch = async (input) => {
  throw new Error(`Unmocked network call to ${typeof input === "string" ? input : (input?.url ?? input)}`);
};
