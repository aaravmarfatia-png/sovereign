// Stands in for @tauri-apps/api/core so the desktop views run unchanged.
import { bridge } from "../bridge"

export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return bridge().invoke<T>(cmd, args)
}
