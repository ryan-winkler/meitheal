import { expect, test } from "@playwright/test"
import { compactDomCalls } from "../../apps/web/scripts/compact-dom-calls.mjs"

const query = 'document.querySelector("main");'
const repeated = query.repeat(4)

test("only direct browser calls share a helper and the receiver is looked up on every call", () => {
  const extras = [
    "document.querySelector?.(selector)", "document?.querySelector(selector)",
    "other.document.querySelector(selector)", "register(document.querySelector)",
    'const note = "document.querySelector(selector)"',
    'const pattern = /document.querySelector\(selector\)/',
  ]
  const output = compactDomCalls(repeated + extras.join(";"))
  // The property name in other.document is a conservative reason to
  // leave the entire module alone.
  expect(output).toBe(repeated + extras.join(";"))
  const safe = extras.filter(line => !line.startsWith("other."))
  const transformed = compactDomCalls(repeated + safe.join(";"))
  expect(transformed).toContain("__meitheal_dom_0(\"main\");".repeat(4))
  expect(transformed).toContain("return document.querySelector(value)")
  expect(transformed).toContain(safe.join(";"))
  expect(compactDomCalls(query.repeat(3))).toBe(query.repeat(3))
})

test("bindings, escaped names, direct eval and generated name collisions stay unchanged", () => {
  for (const prefix of [
    "const document = alternate;", "let {document} = alternate;", "class document {}",
    "function f(document){}", "function f({x: document}){}", "function document(){}",
    "try{}catch(document){}", "import document from './x.js';",
    "const doc\\u0075ment = alternate;", "const __meitheal_dom_0 = 5;", "eval(code);",
  ]) {
    expect(compactDomCalls(prefix + repeated)).toBe(prefix + repeated)
  }
})

test("nested calls and spreads keep the original method lookup order", () => {
  const source = 'document.createElement(document.getElementById(...args).tagName,{is:"x"});'.repeat(4)
  expect(compactDomCalls(source)).toBe(source)
})

test("side effects during argument evaluation cannot replace the method for that call", () => {
  for (const method of ["createElement", "getElementById", "querySelector", "querySelectorAll", "addEventListener"]) {
    const target = "document." + method
    const literal = (target + '("main");').repeat(4)
    const dynamic = [
      target + '((' + target + '=next,"main"));',
      target + '(options.selector);', target + '(selector);', target + '(`#${value}`);',
    ].join("")
    expect(compactDomCalls(literal + dynamic)).toContain(dynamic)
  }
})
