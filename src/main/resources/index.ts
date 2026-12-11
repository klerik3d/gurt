// The resource broker for the app (docs/requirements-docker-resources.md): the
// broker over the docker CLI and the files under the gurt root. kernel.ts
// creates one, starts it after the boot restore and hands it to the check port.
import { createLogger } from '../log'
import * as store from '../store'
import { ResourceBroker } from './broker'
import { brokerStore, dockerPort } from './docker'

export { ResourceBroker, type Lease, type LeaseRequest } from './broker'

const log = createLogger('resources')

export function createResourceBroker(opts: { labelOf: (session: string) => string }): ResourceBroker {
  // A shorter sample interval for the smoke (scripts/smoke-rpm-check.mjs); not a setting.
  const tick = Number(process.env['GURT_RESOURCES_TICK_MS'])
  return new ResourceBroker({
    docker: dockerPort,
    store: brokerStore,
    settings: () => store.getResourceSettings(),
    labelOf: opts.labelOf,
    ...(tick >= 500 && { tickMs: tick }),
    warn: (msg, ctx) => log.warn(msg, ctx),
    info: (msg, ctx) => log.info(msg, ctx)
  })
}
