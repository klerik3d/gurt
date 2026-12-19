// `RpmPort` (docs/requirements-delivery.md §11) over RPM's public interface.
// Notes from T1: `enabled` is the executor's RPM config; `live` is `Rpm.owns`,
// true for a reviewer too, but DPM asks it only of writers (executors).
import type { RpmPort } from '../../dpm/main'
import type { Rpm } from '../../rpm/main'

export function createDpmRpmPort(rpm: Rpm): RpmPort {
  return {
    marks: (executor) => rpm.marks(executor),
    onChange: (fn) => rpm.onChange(fn),
    enabled: (executor) => rpm.config(executor).enabled,
    live: (executor) => rpm.owns(executor),
    status: (executor) => rpm.overview().find((b) => b.executor === executor)?.status,
    setBaseOverride: (executor, key, base) => rpm.setBaseOverride(executor, key, base)
  }
}
