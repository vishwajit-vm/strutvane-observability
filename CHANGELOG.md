# @strutvane/observability

## 0.1.6

### Patch Changes

- 2cdd554: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.5

### Patch Changes

- 614bb1d: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.
- 148805d: `permissionGate()` admits a platform admin whose role holds `*` once `observability` is in `wildcardExclude` and `observability.view` is granted by name (observability#29). Before, its random-resource probe matched the `*` and the gate refused every such admin, whatever was granted by name, so `GET /_strutvane/metrics` answered 404 for them.
  
  The gate now follows the same rule as `@strutvane/inspector` and `@strutvane/api-explorer`: after the permission itself it checks a random action on `observability` (a wildcard that reaches the resource refuses) and the action on a random resource; only when that one is allowed, a random action on a random resource tells a full `*` (which has just been shown not to reach `observability`, so the exact grant decides) from an action wildcard such as `*.view` (refused). Exact grants cost three checks, and the probe names are fixed per gate. Wildcards that reach `observability` (`*`, `*.view`, `observability.*`) still never admit, and tenant actors are still refused.

## 0.1.4

### Patch Changes

- d2438b4: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.3

### Patch Changes

- `telemetry.sdk.version` and the instrumentation scope version now report the installed version: `PACKAGE_VERSION` is read from package.json instead of a hand-written copy, which had stayed at 0.1.0 through 0.1.2.

## 0.1.2

### Patch Changes

- Works with `@strutvane/framework` 0.5: the peer dependency and `strutvane.compat` now accept `^0.5.0` as well, so the 0.5 CLI installs the package (`node strut add observability`, or `npm install @strutvane/observability` then `node strut install:observability`). The tests now run against framework 0.5.0. No code changes.

## 0.1.1

### Patch Changes

- 0a3f678: The generated `config/observability.ts` keeps the default trace-context setting (it now explains the option in a comment instead of setting it), and the README documents `node strut add observability` as the install command (`node strut install:observability` arrives with framework 0.5) and no longer says the package is unpublished.

## 0.1.0

### Minor Changes

- b7e0278: First release of `@strutvane/observability` for `@strutvane/framework` 0.4: OpenTelemetry traces (a server span per request named by the route template, query child spans, consumer spans for processed jobs, W3C `traceparent` continued) and metrics (request, query and job duration histograms, a job event counter), exported over OTLP/HTTP with JSON bodies by a built-in exporter with no runtime dependencies. It is off until `OTEL_EXPORTER_OTLP_ENDPOINT` (or the config) is set, honours the standard `OTEL_*` variables, redacts every exported string, never exports SQL bindings, bodies or credential headers, and drops data instead of slowing requests when the collector is down. A Prometheus endpoint (`/_strutvane/metrics`) is closed unless `OBSERVABILITY_METRICS_TOKEN` (32+ characters) or a bound gate admits the caller. `node strut install:observability` writes the config, empty env keys and the provider.
