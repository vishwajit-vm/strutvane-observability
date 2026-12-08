/**
 * In-memory metric instruments: monotonic counters and explicit-bucket histograms, aggregated
 * cumulatively (the totals since the process started).
 *
 * **Why cumulative:** Prometheus scrapes totals, and an OTLP push that is lost costs nothing
 * because the next push carries the totals again. Memory stays bounded because every instrument
 * keeps at most `maxSeries` label sets; further label sets fold into a single series labelled
 * `otel.metric.overflow="true"` (the OpenTelemetry cardinality-limit convention), so a flood of
 * distinct values (random paths, job names) can't grow memory or a scrape without bound.
 *
 * @module
 */

/** A metric label value. */
export type AttributeValue = string | number | boolean

/**
 * Labels (OpenTelemetry attributes) on a measurement or span.
 *
 * @example
 * const attrs: Attributes = { 'http.request.method': 'GET', 'http.response.status_code': 200 }
 */
export type Attributes = Readonly<Record<string, AttributeValue>>

/** The overflow series' attributes. */
export const OVERFLOW_ATTRIBUTES: Attributes = Object.freeze({ 'otel.metric.overflow': true })

/**
 * Bucket boundaries for durations in seconds (the OpenTelemetry semantic-convention advice for
 * `http.server.request.duration`).
 */
export const DURATION_BUCKETS: readonly number[] = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
])

/** What describes an instrument. */
export interface InstrumentInfo {
  readonly name: string
  readonly description: string
  /** UCUM unit (`s`, `1`, `{job}`). */
  readonly unit: string
}

/** One counter series. */
export interface CounterPoint {
  readonly attributes: Attributes
  readonly value: number
}

/** One histogram series. */
export interface HistogramPoint {
  readonly attributes: Attributes
  readonly count: number
  readonly sum: number
  readonly min: number
  readonly max: number
  /** Per bucket (not cumulative), `boundaries.length + 1` entries. */
  readonly buckets: readonly number[]
}

/**
 * A collected instrument.
 *
 * @example
 * for (const metric of registry.collect()) console.log(metric.name)
 */
export type MetricData =
  | (InstrumentInfo & { readonly kind: 'counter'; readonly points: readonly CounterPoint[] })
  | (InstrumentInfo & {
      readonly kind: 'histogram'
      readonly boundaries: readonly number[]
      readonly points: readonly HistogramPoint[]
    })

interface HistogramState {
  readonly attributes: Attributes
  count: number
  sum: number
  min: number
  max: number
  readonly buckets: number[]
}

/** The key that identifies a label set (sorted, so attribute order doesn't matter). */
function seriesKey(attributes: Attributes): string {
  return JSON.stringify(Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** Find or add the series, folding into the overflow series once the limit is reached. */
function series<T>(
  map: Map<string, T>,
  attributes: Attributes,
  limit: number,
  create: (attributes: Attributes) => T,
): T {
  const key = seriesKey(attributes)
  const found = map.get(key)
  if (found !== undefined) return found
  if (map.size >= limit) {
    const overflowKey = seriesKey(OVERFLOW_ATTRIBUTES)
    const overflow = map.get(overflowKey)
    if (overflow !== undefined) return overflow
    const created = create(OVERFLOW_ATTRIBUTES)
    map.set(overflowKey, created)
    return created
  }
  const created = create(attributes)
  map.set(key, created)
  return created
}

/**
 * A monotonic counter.
 *
 * @example
 * jobs.add(1, { 'strutvane.job.event': 'processed' })
 */
export class Counter {
  readonly info: InstrumentInfo
  readonly #limit: number
  readonly #series = new Map<string, { attributes: Attributes; value: number }>()

  constructor(info: InstrumentInfo, limit: number) {
    this.info = info
    this.#limit = limit
  }

  /** Add a non-negative amount (negative or non-finite amounts are ignored: counters only grow). */
  add(amount: number, attributes: Attributes = {}): void {
    if (!Number.isFinite(amount) || amount < 0) return
    series(this.#series, attributes, this.#limit, (attrs) => ({
      attributes: attrs,
      value: 0,
    })).value += amount
  }

  /** The series right now. */
  collect(): MetricData {
    return {
      ...this.info,
      kind: 'counter',
      points: [...this.#series.values()].map((s) => ({ attributes: s.attributes, value: s.value })),
    }
  }
}

/**
 * An explicit-bucket histogram.
 *
 * @example
 * duration.record(0.042, { 'http.route': '/posts/:id' })
 */
export class Histogram {
  readonly info: InstrumentInfo
  readonly boundaries: readonly number[]
  readonly #limit: number
  readonly #series = new Map<string, HistogramState>()

  constructor(
    info: InstrumentInfo,
    limit: number,
    boundaries: readonly number[] = DURATION_BUCKETS,
  ) {
    this.info = info
    this.#limit = limit
    this.boundaries = boundaries
  }

  /** Record one measurement (non-finite or negative values are ignored). */
  record(value: number, attributes: Attributes = {}): void {
    if (!Number.isFinite(value) || value < 0) return
    const state = series(this.#series, attributes, this.#limit, (attrs) => ({
      attributes: attrs,
      count: 0,
      sum: 0,
      min: Number.POSITIVE_INFINITY,
      max: Number.NEGATIVE_INFINITY,
      buckets: new Array<number>(this.boundaries.length + 1).fill(0),
    }))
    state.count += 1
    state.sum += value
    state.min = Math.min(state.min, value)
    state.max = Math.max(state.max, value)
    // Bucket i holds values in (boundaries[i-1], boundaries[i]] (OTLP's explicit-bucket rule).
    let index = this.boundaries.findIndex((bound) => value <= bound)
    if (index === -1) index = this.boundaries.length
    state.buckets[index] = (state.buckets[index] ?? 0) + 1
  }

  /** The series right now. */
  collect(): MetricData {
    return {
      ...this.info,
      kind: 'histogram',
      boundaries: this.boundaries,
      points: [...this.#series.values()].map((s) => ({
        attributes: s.attributes,
        count: s.count,
        sum: s.sum,
        min: s.min,
        max: s.max,
        buckets: [...s.buckets],
      })),
    }
  }
}

/**
 * The instruments of one process, created once and collected by the OTLP pusher and the
 * Prometheus endpoint alike.
 *
 * @example
 * const registry = new MetricRegistry(1_000, Date.now())
 * registry.counter({ name: 'strutvane.queue.jobs', description: 'Queue job events', unit: '{event}' })
 */
export class MetricRegistry {
  /** Epoch ms when aggregation started (the cumulative start time). */
  readonly startedAt: number
  readonly #limit: number
  readonly #instruments = new Map<string, Counter | Histogram>()

  constructor(maxSeries: number, startedAt: number) {
    this.#limit = maxSeries
    this.startedAt = startedAt
  }

  /** The counter with this name (created on first use). */
  counter(info: InstrumentInfo): Counter {
    const existing = this.#instruments.get(info.name)
    if (existing instanceof Counter) return existing
    const created = new Counter(info, this.#limit)
    this.#instruments.set(info.name, created)
    return created
  }

  /** The histogram with this name (created on first use). */
  histogram(info: InstrumentInfo, boundaries?: readonly number[]): Histogram {
    const existing = this.#instruments.get(info.name)
    if (existing instanceof Histogram) return existing
    const created = new Histogram(info, this.#limit, boundaries)
    this.#instruments.set(info.name, created)
    return created
  }

  /** Every instrument with at least one series. */
  collect(): MetricData[] {
    return [...this.#instruments.values()]
      .map((instrument) => instrument.collect())
      .filter((metric) => metric.points.length > 0)
  }
}
