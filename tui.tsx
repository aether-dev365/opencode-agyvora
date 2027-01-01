import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { Portal, useTerminalDimensions } from "@opentui/solid"
import type { BaseRenderable, BoxRenderable } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { menu } from "./src/plugin/menu.mjs"
import {
  cacheRow,
  footerStatus,
  registerCommands,
  syncForms,
  syncToolErrors,
  waitForCacheRow,
} from "./src/plugin/tui.mjs"

// In 2.7 the status slot precedes the built-in usage row. Mount only our
// suffix in that row, leaving its context, live status and shortcuts intact.
function CacheSuffix(props: { ctx: Plugin.Context; text: string }) {
  let anchor: BoxRenderable | undefined
  const [row, setRow] = createSignal<BaseRenderable>()
  const dimensions = useTerminalDimensions()
  createEffect(() => {
    const width = dimensions().width
    const suffix = props.text
    const renderer = props.ctx.renderer
    const place = () => setRow((mounted) => cacheRow(anchor, width, suffix, mounted))
    onCleanup(waitForCacheRow(renderer, place))
  })
  return (
    <>
      <box ref={anchor} visible={false} />
      <Show when={row()} keyed>
        {(target) => (
          <Portal mount={target}>
            <text fg={props.ctx.theme.text.muted} wrapMode="none">
              {props.text}
            </text>
          </Portal>
        )}
      </Show>
    </>
  )
}

type Slot = Parameters<Plugin.Context["ui"]["slot"]>[0]
type FooterInput = Parameters<Extract<Slot, { append: "prompt.footer.status" }>["render"]>[0]

function UsageFallback({ ctx, input }: { ctx: Plugin.Context; input: FooterInput }) {
  return (
    <Show when={footerStatus(ctx, input)} keyed>
      {(text) =>
        text.startsWith(" · ") ? (
          <CacheSuffix ctx={ctx} text={text} />
        ) : (
          <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
            {text}
          </text>
        )
      }
    </Show>
  )
}

export default {
  id: "local.agyvora.forms",
  setup(ctx) {
    const rpc = ctx.client.rpc(menu)
    registerCommands(ctx, rpc)
    const stop = syncForms(ctx)
    const unsubscribe = syncToolErrors(ctx, rpc)
    const remove = ctx.ui.slot({
      append: "prompt.footer.status",
      render: (input: FooterInput) => <UsageFallback ctx={ctx} input={input} />,
    })
    return () => {
      stop()
      unsubscribe()
      remove()
    }
  },
} satisfies Plugin.Definition
