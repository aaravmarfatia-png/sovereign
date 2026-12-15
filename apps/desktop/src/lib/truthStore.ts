import { create } from "zustand"

import { api, errorMessage, type SearchHit, type TrustedDomain } from "./ipc"

type TruthState = {
  query: string
  hits: SearchHit[]
  searchMs: number | null
  domains: TrustedDomain[]
  error: string | null
  setQuery: (q: string) => void
  runSearch: () => Promise<void>
  loadDomains: () => Promise<void>
  addDomain: (d: string) => Promise<boolean>
  toggleBlocked: (d: TrustedDomain) => Promise<void>
  nudgeWeight: (d: TrustedDomain, delta: number) => Promise<void>
  remove: (d: TrustedDomain) => Promise<void>
}

let searchSeq = 0

export const useTruth = create<TruthState>((set, get) => {
  const replace = (d: TrustedDomain) =>
    set((s) => ({ domains: s.domains.map((x) => (x.id === d.id ? d : x)), error: null }))
  const guard = async (f: () => Promise<void>) => {
    try {
      await f()
    } catch (e) {
      set({ error: errorMessage(e) })
    }
  }

  return {
    query: "",
    hits: [],
    searchMs: null,
    domains: [],
    error: null,
    setQuery: (query) => set({ query }),
    runSearch: () =>
      guard(async () => {
        const seq = ++searchSeq
        const t = performance.now()
        const hits = await api.search(get().query)
        if (seq === searchSeq) set({ hits, searchMs: performance.now() - t, error: null }) // drop stale responses
      }),
    loadDomains: () => guard(async () => set({ domains: await api.domains(), error: null })),
    addDomain: async (d) => {
      try {
        await api.addDomain(d)
        await get().loadDomains()
        return true
      } catch (e) {
        set({ error: errorMessage(e) })
        return false
      }
    },
    toggleBlocked: (d) => guard(async () => replace(await api.setBlocked(d.id, !d.blocked))),
    nudgeWeight: (d, delta) =>
      guard(async () => {
        const w = Math.min(10, Math.max(0, Math.round((d.trust_weight + delta) * 2) / 2))
        replace(await api.setWeight(d.id, w))
      }),
    remove: (d) =>
      guard(async () => {
        await api.removeDomain(d.id)
        set((s) => ({ domains: s.domains.filter((x) => x.id !== d.id), error: null }))
      }),
  }
})
