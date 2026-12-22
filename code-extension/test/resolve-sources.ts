// The sources leave out the ending of a file name in an import, as the bundler allows, and Node.js needs it.
import { registerHooks } from "node:module";

registerHooks({
  resolve: (specifier, context, nextResolve) => nextResolve(context.parentURL?.endsWith(".ts") && /^\.\.?\/(?:.*\/)?[^./]+$/.test(specifier) ? `${specifier}.ts` : specifier, context),
});
