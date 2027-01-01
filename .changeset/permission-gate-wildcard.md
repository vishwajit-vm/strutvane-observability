---
"@strutvane/observability": patch
---

`permissionGate()` admits a platform admin whose role holds `*` once `observability` is in `wildcardExclude` and `observability.view` is granted by name (observability#29). Before, its random-resource probe matched the `*` and the gate refused every such admin, whatever was granted by name, so `GET /_strutvane/metrics` answered 404 for them.

The gate now follows the same rule as `@strutvane/inspector` and `@strutvane/api-explorer`: after the permission itself it checks a random action on `observability` (a wildcard that reaches the resource refuses) and the action on a random resource; only when that one is allowed, a random action on a random resource tells a full `*` (which has just been shown not to reach `observability`, so the exact grant decides) from an action wildcard such as `*.view` (refused). Exact grants cost three checks, and the probe names are fixed per gate. Wildcards that reach `observability` (`*`, `*.view`, `observability.*`) still never admit, and tenant actors are still refused.
