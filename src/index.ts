/**
 * `@strutvane/observability`: OpenTelemetry traces and metrics for Strutvane apps, exported over
 * OTLP/HTTP (JSON), plus a deny-by-default Prometheus metrics endpoint.
 *
 * Most apps only install it (`node strut install:observability`) and set
 * `OTEL_EXPORTER_OTLP_ENDPOINT`; the provider lives at `@strutvane/observability/provider`. This
 * entry exports the building blocks for tests, scripts and other tools: the settings resolver,
 * the `traceparent` parser, the metric instruments and the Prometheus and OTLP encoders. None of
 * them has side effects on import.
 *
 * @example
 * import { parseTraceparent, toPrometheus } from '@strutvane/observability'
 *
 * @module
 */
export {
  bearerMatches,
  METRICS_VIEW_PERMISSION,
  type MetricsAccessContext,
  type MetricsGate,
  MIN_TOKEN_LENGTH,
  type PermissionGateOptions,
  permissionGate,
} from './access.ts'
export {
  createMetricsEndpoint,
  type MetricsCaller,
  type MetricsEndpoint,
  type MetricsEndpointOptions,
} from './endpoint.ts'
export {
  isObservabilityError,
  ObservabilityError,
  type ObservabilityErrorCode,
  type ObservabilityProblem,
  PROBLEMS,
} from './errors.ts'
export {
  type ExportResult,
  type ExportTarget,
  type FetchLike,
  MetricPusher,
  type MetricPusherOptions,
  postJson,
  SpanBatcher,
  type SpanBatcherOptions,
} from './exporter.ts'
export {
  type Attributes,
  type AttributeValue,
  Counter,
  type CounterPoint,
  DURATION_BUCKETS,
  Histogram,
  type HistogramPoint,
  type InstrumentInfo,
  type MetricData,
  MetricRegistry,
  OVERFLOW_ATTRIBUTES,
} from './metrics.ts'
export {
  encodeMetrics,
  encodeSpans,
  type FinishedSpan,
  type Scope,
  SPAN_KIND,
  STATUS_CODE,
  toUnixNano,
} from './otlp.ts'
export { PROMETHEUS_CONTENT_TYPE, prometheusName, toPrometheus } from './prometheus.ts'
export { type SamplerKind, type SamplerSettings, shouldSample } from './sampler.ts'
export {
  CONFIG_KEY,
  type EnvLookup,
  type ObservabilitySettings,
  parseKeyValueList,
  type ResolvedSettings,
  resolveSettings,
  type SettingsWarning,
} from './settings.ts'
export {
  headerAllowList,
  normaliseMethod,
  REFUSED_HEADERS,
  sqlOperation,
  stripLiterals,
} from './spans.ts'
export { newSpanId, newTraceId, type ParentContext, parseTraceparent } from './traceparent.ts'
