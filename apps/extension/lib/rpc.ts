import type { HostError, Method, Methods, RpcRequestMessage, RpcResponse } from "./protocol"

export class RpcError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message)
  }
}

/** Calls the native host through the background worker. */
export async function rpc<M extends Method>(method: M, params?: Methods[M]["params"]): Promise<Methods[M]["result"]> {
  const msg: RpcRequestMessage = { kind: "sov-rpc", method, params }
  const res = (await chrome.runtime.sendMessage(msg)) as RpcResponse<Methods[M]["result"]> | undefined
  if (!res) throw new RpcError("bridge", "no response from background worker")
  if (!res.ok) throw new RpcError(res.error.kind, res.error.message)
  return res.result
}

export function describeError(e: unknown): HostError {
  if (e instanceof RpcError) return { kind: e.kind, message: e.message }
  return { kind: "unknown", message: e instanceof Error ? e.message : String(e) }
}
