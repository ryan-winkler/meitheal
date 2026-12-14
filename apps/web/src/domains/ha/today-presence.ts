import { readWithinLimit } from "@lib/bounded-body"
import { haRestFetch } from "./ha-connection"

type Presence = "Home" | "Away" | "Unknown"

// Core evaluates a fixed template. Only the visible roster IDs are variables.
// Zone names, coordinates and tracker data never leave Home Assistant.
const presenceTemplate = `
{% set ns = namespace(rows=[]) %}
{% for p in states.person if p.attributes.user_id is defined and p.attributes.user_id in users %}
  {% set status = 'Home' if p.state == 'home' else 'Away' if p.state == 'not_home' else 'Unknown' %}
  {% set ns.rows = ns.rows + [[p.attributes.user_id, status]] %}
{% endfor %}
{{ ns.rows | to_json }}`

export async function visiblePresence(people: Array<{ id: string }>, signal: AbortSignal) {
  const users = people.filter(p => /^ha_[a-f0-9]{32}$/.test(p.id)).slice(0, 24).map(p => p.id.slice(3))
  const states = new Map<string, Presence>()
  if (!users.length) return states
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)])
    const response = await haRestFetch("/api/template", {
      method: "POST", signal: deadline,
      body: JSON.stringify({ template: presenceTemplate, variables: { users } }),
    })
    if (!response?.ok) {
      await response?.body?.cancel()
      return states
    }
    const body = await readWithinLimit(response.body, 4096, deadline)
    const rows: unknown = body && JSON.parse(body.toString())
    if (Array.isArray(rows)) for (const row of rows) {
      if (!Array.isArray(row) || !users.includes(row[0])) continue
      const id = "ha_" + row[0]
      states.set(id, !states.has(id) && (row[1] === "Home" || row[1] === "Away") ? row[1] : "Unknown")
    }
  } catch { /* Missing or disabled Core support must not hide the schedule. */ }
  return states
}
