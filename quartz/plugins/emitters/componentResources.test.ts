import test, { after, before, describe } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import esbuild from "esbuild"
import { sassPlugin } from "esbuild-sass-plugin"
import type { QuartzConfig } from "../../cfg"
import type { QuartzComponent } from "../../components/types"
import type { QuartzEmitterPluginInstance } from "../types"
import type { BuildCtx } from "../../util/ctx"
import type { FilePath } from "../../util/path"
import type { StaticResources } from "../../util/resources"

interface LoadedModules {
  ComponentResources: () => QuartzEmitterPluginInstance
  emitContent: (ctx: BuildCtx, content: []) => Promise<void>
  pageResources: (baseDir: string, staticResources: StaticResources) => StaticResources
}

let loaded: LoadedModules
let bundleFile: string
let tempOutputRoot: string

function sha256Hex8(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 8)
}

async function drainEmitted(
  emitted: Promise<FilePath[]> | AsyncGenerator<FilePath> | null,
): Promise<void> {
  if (!emitted) return
  if (Symbol.asyncIterator in emitted) {
    for await (const _ of emitted) {
      // exhaust async generator
    }
  } else {
    await emitted
  }
}

function makeTestCtx(outputDir: string, emitters: QuartzEmitterPluginInstance[]): BuildCtx {
  const cfg: QuartzConfig = {
    configuration: {
      pageTitle: "Test Site",
      enableSPA: false,
      enablePopovers: false,
      analytics: null,
      ignorePatterns: [],
      defaultDateType: "modified",
      baseUrl: "example.com",
      locale: "en-US",
      theme: {
        fontOrigin: "local",
        cdnCaching: true,
        typography: {
          header: "Schibsted Grotesk",
          body: "Source Sans Pro",
          code: "IBM Plex Mono",
        },
        colors: {
          lightMode: {
            light: "#ffffff",
            lightgray: "#eeeeee",
            gray: "#888888",
            darkgray: "#444444",
            dark: "#111111",
            secondary: "#224488",
            tertiary: "#4488aa",
            highlight: "rgba(0,0,0,0.05)",
            textHighlight: "#ffff0055",
          },
          darkMode: {
            light: "#111111",
            lightgray: "#222222",
            gray: "#777777",
            darkgray: "#cccccc",
            dark: "#eeeeee",
            secondary: "#6699ff",
            tertiary: "#88bbdd",
            highlight: "rgba(255,255,255,0.08)",
            textHighlight: "#ffff0055",
          },
        },
      },
    },
    plugins: {
      transformers: [],
      filters: [],
      emitters,
    },
  }

  return {
    buildId: "test-build",
    argv: {
      directory: "content",
      verbose: false,
      output: outputDir,
      serve: false,
      watch: false,
      port: 8080,
      wsPort: 3001,
    },
    cfg,
    allSlugs: [],
    allFiles: [],
    incremental: false,
  }
}

function makeDummyComponentEmitter(opts: {
  css: string
  beforeDOMLoaded: string
  afterDOMLoaded: string
}): QuartzEmitterPluginInstance {
  const Component: QuartzComponent = () => null
  Component.css = opts.css
  Component.beforeDOMLoaded = opts.beforeDOMLoaded
  Component.afterDOMLoaded = opts.afterDOMLoaded

  return {
    name: "DummyComponentEmitter",
    getQuartzComponents: () => [Component],
    async emit() {
      return []
    },
  }
}

before(async () => {
  const repoRoot = process.cwd()
  tempOutputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "quartz-component-resources-"))
  bundleFile = path.join(
    repoRoot,
    "quartz",
    "plugins",
    "emitters",
    `.tmp-component-resources-test-${process.pid}.mjs`,
  )

  await esbuild.build({
    stdin: {
      contents: `
        export { ComponentResources } from "./quartz/plugins/emitters/componentResources"
        export { emitContent } from "./quartz/processors/emit"
        export { pageResources } from "./quartz/components/renderPage"
      `,
      resolveDir: repoRoot,
      loader: "ts",
    },
    outfile: bundleFile,
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    jsxImportSource: "preact",
    packages: "external",
    plugins: [
      sassPlugin({
        type: "css-text",
        cssImports: true,
      }),
      sassPlugin({
        filter: /\.inline\.scss$/,
        type: "css",
        cssImports: true,
      }),
      {
        name: "inline-script-loader",
        setup(build) {
          build.onLoad({ filter: /\.inline\.(ts|js)$/ }, async (args) => {
            let text = await fs.readFile(args.path, "utf8")
            text = text.replace("export default", "").replace("export", "")
            const transpiled = await esbuild.build({
              stdin: {
                contents: text,
                loader: "ts",
                resolveDir: path.dirname(args.path),
                sourcefile: args.path,
              },
              write: false,
              bundle: true,
              minify: true,
              platform: "browser",
              format: "esm",
            })
            return {
              contents: transpiled.outputFiles[0].text,
              loader: "text",
            }
          })
        },
      },
    ],
  })

  loaded = (await import(pathToFileURL(bundleFile).href)) as LoadedModules
})

after(async () => {
  await fs.rm(bundleFile, { force: true })
  await fs.rm(tempOutputRoot, { recursive: true, force: true })
})

describe("asset cache-busting hashes", () => {
  test("pageResources appends ?v=<hash> when assetHashes is set and omits it when absent", () => {
    const base: StaticResources = {
      css: [],
      js: [],
      additionalHead: [],
    }

    const unversioned = loaded.pageResources("..", base)
    assert.equal(unversioned.css[0].content, "../index.css")
    assert.deepEqual(
      unversioned.js.filter((j) => j.contentType === "external").map((j) => j.src),
      ["../prescript.js", "../postscript.js"],
    )

    const versioned = loaded.pageResources(".", {
      ...base,
      assetHashes: {
        css: "11223344",
        prescript: "aabbccdd",
        postscript: "deadbeef",
      },
    })
    assert.equal(versioned.css[0].content, "./index.css?v=11223344")
    assert.deepEqual(
      versioned.js.filter((j) => j.contentType === "external").map((j) => j.src),
      ["./prescript.js?v=aabbccdd", "./postscript.js?v=deadbeef"],
    )
  })

  test("changing CSS or JS changes only the affected 8-hex hash matching emitted file bytes", async () => {
    const runVariant = async (
      name: string,
      opts: { css: string; beforeDOMLoaded: string; afterDOMLoaded: string },
    ) => {
      const outDir = path.join(tempOutputRoot, name)
      const plugin = loaded.ComponentResources()
      const ctx = makeTestCtx(outDir, [makeDummyComponentEmitter(opts), plugin])
      const resources: StaticResources = { css: [], js: [], additionalHead: [] }
      await drainEmitted(plugin.emit(ctx, [], resources))

      const [cssFile, preFile, postFile] = await Promise.all([
        fs.readFile(path.join(outDir, "index.css"), "utf8"),
        fs.readFile(path.join(outDir, "prescript.js"), "utf8"),
        fs.readFile(path.join(outDir, "postscript.js"), "utf8"),
      ])

      assert.match(resources.assetHashes?.css ?? "", /^[0-9a-f]{8}$/)
      assert.match(resources.assetHashes?.prescript ?? "", /^[0-9a-f]{8}$/)
      assert.match(resources.assetHashes?.postscript ?? "", /^[0-9a-f]{8}$/)
      assert.equal(resources.assetHashes?.css, sha256Hex8(cssFile))
      assert.equal(resources.assetHashes?.prescript, sha256Hex8(preFile))
      assert.equal(resources.assetHashes?.postscript, sha256Hex8(postFile))

      return resources.assetHashes!
    }

    const base = await runVariant("base", {
      css: ".probe { color: #112233; }",
      beforeDOMLoaded: "window.__pre = 1;",
      afterDOMLoaded: "window.__post = 1;",
    })
    const cssChanged = await runVariant("css-changed", {
      css: ".probe { color: #445566; }",
      beforeDOMLoaded: "window.__pre = 1;",
      afterDOMLoaded: "window.__post = 1;",
    })
    assert.notEqual(cssChanged.css, base.css)
    assert.equal(cssChanged.prescript, base.prescript)
    assert.equal(cssChanged.postscript, base.postscript)

    const preChanged = await runVariant("pre-changed", {
      css: ".probe { color: #112233; }",
      beforeDOMLoaded: "window.__pre = 2;",
      afterDOMLoaded: "window.__post = 1;",
    })
    assert.equal(preChanged.css, base.css)
    assert.notEqual(preChanged.prescript, base.prescript)
    assert.equal(preChanged.postscript, base.postscript)

    const postChanged = await runVariant("post-changed", {
      css: ".probe { color: #112233; }",
      beforeDOMLoaded: "window.__pre = 1;",
      afterDOMLoaded: "window.__post = 2;",
    })
    assert.equal(postChanged.css, base.css)
    assert.equal(postChanged.prescript, base.prescript)
    assert.notEqual(postChanged.postscript, base.postscript)
  })

  test("emitContent populates assetHashes before page emitters even when ComponentResources is last", async () => {
    const outDir = path.join(tempOutputRoot, "ordering")
    let observedPageResources: StaticResources | undefined

    const pageLikeEmitter: QuartzEmitterPluginInstance = {
      name: "PageLikeEmitter",
      async emit(_ctx, _content, resources) {
        observedPageResources = loaded.pageResources("..", resources)
        return [] as FilePath[]
      },
    }

    // Place ComponentResources LAST in cfg.plugins.emitters
    const ctx = makeTestCtx(outDir, [pageLikeEmitter, loaded.ComponentResources()])
    await loaded.emitContent(ctx, [])

    const [cssFile, preFile, postFile] = await Promise.all([
      fs.readFile(path.join(outDir, "index.css"), "utf8"),
      fs.readFile(path.join(outDir, "prescript.js"), "utf8"),
      fs.readFile(path.join(outDir, "postscript.js"), "utf8"),
    ])

    assert.ok(observedPageResources)
    assert.equal(observedPageResources.css[0].content, `../index.css?v=${sha256Hex8(cssFile)}`)
    assert.deepEqual(
      observedPageResources.js.filter((j) => j.contentType === "external").map((j) => j.src),
      [`../prescript.js?v=${sha256Hex8(preFile)}`, `../postscript.js?v=${sha256Hex8(postFile)}`],
    )
  })

  test("ComponentResources.partialEmit preserves assetHashes onto fresh staticResources", async () => {
    const outDir = path.join(tempOutputRoot, "partial")
    const plugin = loaded.ComponentResources()
    const ctx = makeTestCtx(outDir, [plugin])

    const initialResources: StaticResources = { css: [], js: [], additionalHead: [] }
    await drainEmitted(plugin.emit(ctx, [], initialResources))

    const freshResources: StaticResources = { css: [], js: [], additionalHead: [] }
    const partial = plugin.partialEmit!(ctx, [], freshResources, [])
    assert.ok(partial && Symbol.asyncIterator in partial)
    await drainEmitted(partial)

    assert.deepEqual(freshResources.assetHashes, initialResources.assetHashes)
  })
})
