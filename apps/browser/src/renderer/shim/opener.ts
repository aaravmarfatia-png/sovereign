// Stands in for @tauri-apps/plugin-opener: links open as browser tabs.
import { bridge } from "../bridge"

export async function openUrl(url: string): Promise<void> {
  await bridge().invoke("open_url", { url })
}
