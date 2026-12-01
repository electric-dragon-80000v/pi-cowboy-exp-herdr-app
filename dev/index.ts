/**
 * Pi's own entry for the dev package. Pi loads every installed package as an
 * extension and hands it Pi's extension API, which is not the `CowboyPluginApi`
 * a pi-cowboy plugin receives, so this factory registers nothing. The plugin
 * itself is declared under `pi-cowboy.plugin` in this package's package.json and
 * loaded by pi-cowboy from there.
 *
 * That entry points at `../dist/plugin.js`, not at `../src/plugin.ts` the way
 * pi-cowboy's own `dev/index.ts` points at its source: pi-cowboy loads a plugin
 * module with a plain `import()`, and Node cannot run `src/` as written (its
 * imports name `.js` files, and it uses constructor parameter properties, which
 * need `--experimental-transform-types`). `pnpm run dev:watch` rebuilds `dist/`
 * on save, and pi-cowboy re-imports by mtime on reload.
 */
export default function (): void {}
