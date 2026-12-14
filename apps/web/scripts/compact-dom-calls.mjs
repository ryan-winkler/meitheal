import ts from "typescript"

// Bundle-only helpers. Leave declarations, callbacks, optional calls and
// references in strings alone. Look up methods on each call with their
// native receiver, even when a test or the HA shell replaces them.
const methods = new Set([
  "document.createElement", "document.getElementById", "document.querySelector",
  "document.querySelectorAll",
])

export function compactDomCalls(source) {
  if (!source.includes("document.")) return source
  const tree = ts.createSourceFile("client.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  if (tree.parseDiagnostics.length) return source
  const shadowed = new Set()
  let unsafe = false
  const calls = []
  const counts = new Map()
  function visit(node) {
    if (ts.isIdentifier(node)) {
      // Any possible binding anywhere in the module disqualifies that
      // global. False positives (such as a property name) cost only bytes.
      if (node.parent.name === node) shadowed.add(node.text)
      if (node.text.startsWith("__meitheal_dom_") || node.text === "eval") unsafe = true
    }
    if (ts.isCallExpression(node) && !ts.isOptionalChain(node) && ts.isPropertyAccessExpression(node.expression)) {
      const target = node.expression
      if (ts.isIdentifier(target.expression)) {
        const name = target.getText(tree)
        // The helper reads the method after evaluating arguments. Only move
        // literal evaluation across that lookup. A spread, getter, assignment
        // or other expression could replace the method or its receiver.
        if (methods.has(name) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
          calls.push({ name, receiver: target.expression.text, start: target.getStart(tree), end: target.end })
          counts.set(name, (counts.get(name) ?? 0) + 1)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (unsafe) return source
  let result = ""
  let cursor = 0
  const aliases = new Map()
  for (const { name, receiver, start, end } of calls) {
    if (shadowed.has(receiver) || counts.get(name) < 4) continue
    if (!aliases.has(name)) aliases.set(name, "__meitheal_dom_" + aliases.size)
    result += source.slice(cursor, start) + aliases.get(name)
    cursor = end
  }
  result += source.slice(cursor)
  for (const [name, alias] of aliases) {
    result += `\nfunction ${alias}(value){return ${name}(value)}`
  }
  return result
}
