// macOS adds extended attributes (Finder info, provenance) to files under folders like
// ~/Documents, and codesign refuses to sign bundles that carry them. Strip them before signing.
const { execFileSync } = require("node:child_process")

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === "darwin") execFileSync("xattr", ["-cr", context.appOutDir])
}
