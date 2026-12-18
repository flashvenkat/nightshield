import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The audit child runs trusted local TypeScript directly, without a compiler
// service subprocess. Only this source directory's relative .js imports map to
// corresponding .ts files; package and external imports retain normal resolution.
const sourceRoot = new URL('./', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && /^\.{1,2}\//.test(specifier) && specifier.endsWith('.js')) {
      const target = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (target.href.startsWith(sourceRoot) && existsSync(fileURLToPath(target))) return nextResolve(target.href, context);
    }
    return nextResolve(specifier, context);
  },
});
