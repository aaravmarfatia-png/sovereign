import { Fragment } from "react"

/** A key as a small keycap. The app is keyboard-first, so this is its one signature detail. */
export function Key({ k }: { k: string }) {
  return <kbd className="rounded border border-neutral-700 px-1 font-[inherit] text-neutral-300">{k}</kbd>
}

/** A row of shortcut hints: [["a", "add"], ["c c", "cancel"]]. "c c" means press it twice. */
export function Hints({ items }: { items: Array<[string, string]> }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {items.map(([keys, label]) => (
        <span key={keys + label} className="whitespace-nowrap">
          {keys.split(" ").map((k, i) => <Fragment key={i}>{i > 0 && " "}<Key k={k} /></Fragment>)} {label}
        </span>
      ))}
    </span>
  )
}
