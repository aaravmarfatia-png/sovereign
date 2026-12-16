// Stands in for @tauri-apps/api/event.
import { bridge } from "../bridge"

export type Event<T> = { event: string; payload: T }
export type UnlistenFn = () => void

export async function listen<T>(event: string, handler: (e: Event<T>) => void): Promise<UnlistenFn> {
  return bridge().on(event, (payload) => handler({ event, payload: payload as T }))
}
