import { PerfTimer } from "../util/perf"
import { getStaticResourcesFromPlugins } from "../plugins"
import { QuartzEmitterPluginInstance } from "../plugins/types"
import { ProcessedContent } from "../plugins/vfile"
import { QuartzLogger } from "../util/log"
import { trace } from "../util/trace"
import { BuildCtx } from "../util/ctx"
import { styleText } from "util"

export async function emitContent(ctx: BuildCtx, content: ProcessedContent[]) {
  const { argv, cfg } = ctx
  const perf = new PerfTimer()
  const log = new QuartzLogger(ctx.argv.verbose)

  log.start(`Emitting files`)

  let emittedFiles = 0
  const staticResources = getStaticResourcesFromPlugins(ctx)

  const runEmitter = async (emitter: QuartzEmitterPluginInstance) => {
    try {
      const emitted = await emitter.emit(ctx, content, staticResources)
      if (Symbol.asyncIterator in emitted) {
        // Async generator case
        for await (const file of emitted) {
          emittedFiles++
          if (ctx.argv.verbose) {
            console.log(`[emit:${emitter.name}] ${file}`)
          } else {
            log.updateText(`${emitter.name} -> ${styleText("gray", file)}`)
          }
        }
      } else {
        // Array case
        emittedFiles += emitted.length
        for (const file of emitted) {
          if (ctx.argv.verbose) {
            console.log(`[emit:${emitter.name}] ${file}`)
          } else {
            log.updateText(`${emitter.name} -> ${styleText("gray", file)}`)
          }
        }
      }
    } catch (err) {
      trace(`Failed to emit from plugin \`${emitter.name}\``, err as Error)
    }
  }

  // Run ComponentResources before page/other emitters so staticResources.assetHashes
  // is populated regardless of emitter order in quartz.config.ts.
  const componentResourceEmitters = cfg.plugins.emitters.filter(
    (emitter) => emitter.name === "ComponentResources",
  )
  const otherEmitters = cfg.plugins.emitters.filter(
    (emitter) => emitter.name !== "ComponentResources",
  )

  for (const emitter of componentResourceEmitters) {
    await runEmitter(emitter)
  }
  await Promise.all(otherEmitters.map(runEmitter))

  log.end(`Emitted ${emittedFiles} files to \`${argv.output}\` in ${perf.timeSince()}`)
}
