import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import { TruthLens } from "./views/TruthLens"

function App() {
  return (
    <main className="h-screen">
      <TruthLens />
    </main>
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>)
