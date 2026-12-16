// Stands in for @tauri-apps/plugin-dialog (only the folder picker is used).
import { bridge } from "../bridge"

export async function open(opts: { directory?: boolean; title?: string }): Promise<string | null> {
  if (!opts.directory) throw new Error("only folder picking is supported")
  return bridge().invoke<string | null>("pick_folder", { title: opts.title })
}
