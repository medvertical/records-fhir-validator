import { resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { createCliPackValidateRequest } from './cli-args.js';
import { runWithCliEhdsScopes } from './cli-ehds-options.js';
import { runWithCliReleaseScopes } from './cli-release-options.js';
import { buildCliExampleUrlScope, createDefaultCliValidateRequest, disposeCliValidateRequest, prepareCliExecutionContext, validateSingleFile } from './cli-runner.js';
import type { CliOptions, CliWorkerRequest, CliWorkerResponse } from './cli-worker-pool.js';
import { setEngineLogger } from './logger.js';
import { withBatchProfileMetadataCache } from './validation-dependency-snapshot.js';
import { withExampleUrlPackageScope } from './validators/type-validator.js';

setEngineLogger({
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: (message, meta) => {
    if (meta !== undefined) console.error(message, meta);
    else console.error(message);
  },
});

if (!parentPort) {
  throw new Error('cli-worker must run inside a worker thread');
}
const activePort = parentPort;

const { options } = workerData as { options: CliOptions };
if (options.packageCache) {
  process.env.FHIR_PACKAGE_CACHE_PATH = resolve(options.packageCache);
}
if (options.persistTerminologyIndex) {
  process.env.RECORDS_PERSIST_TERMINOLOGY_INDEX = 'true';
}

function postSafe(response: CliWorkerResponse): void {
  try {
    activePort.postMessage(response);
  } catch {
    activePort.postMessage(JSON.parse(JSON.stringify(response)) as CliWorkerResponse);
  }
}

async function runWorkerLoop(): Promise<void> {
  const queue: CliWorkerRequest[] = [];
  let wakeUp: (() => void) | null = null;
  let closed = false;

  activePort.on('message', (message: CliWorkerRequest) => {
    queue.push(message);
    if (wakeUp) {
      const notify = wakeUp;
      wakeUp = null;
      notify();
    }
  });

  activePort.on('close', () => {
    closed = true;
    if (wakeUp) {
      const notify = wakeUp;
      wakeUp = null;
      notify();
    }
  });

  const nextMessage = async (): Promise<CliWorkerRequest | null> => {
    while (queue.length === 0) {
      if (closed) return null;
      await new Promise<void>(resolveWait => {
        wakeUp = resolveWait;
      });
    }
    return queue.shift() ?? null;
  };

  const executionContext = await prepareCliExecutionContext(options);
  const validateRequest = executionContext?.compiledPack
    ? (() => {
      executionContext.packExecutorHandledPolicy = true;
      return createCliPackValidateRequest(options, executionContext.compiledPack, executionContext.packageViewDir);
    })()
    : createDefaultCliValidateRequest(options);

  try {
    await withExampleUrlPackageScope(buildCliExampleUrlScope(options, executionContext), () =>
      withBatchProfileMetadataCache(async () => {
        while (true) {
          const message = await nextMessage();
          if (!message || message.type === 'shutdown') {
            break;
          }
          const scoped = await runWithCliEhdsScopes(options, () =>
            runWithCliReleaseScopes(options, () =>
              validateSingleFile(message.file, options, validateRequest, executionContext),
            ),
          );
          postSafe({
            type: 'result',
            index: message.index,
            outcome: {
              ...scoped.value.value,
              ...(scoped.actorObligations ? { actorObligations: scoped.actorObligations } : {}),
              ...(scoped.txLog ? { txLog: scoped.txLog } : {}),
              ...(scoped.value.mustSupportSummaries ? { mustSupportSummaries: scoped.value.mustSupportSummaries } : {}),
            },
          });
        }
      }),
    );
  } finally {
    disposeCliValidateRequest(validateRequest);
  }

  activePort.close();
}

runWorkerLoop().catch((err: unknown) => {
  postSafe({
    type: 'fatal',
    error: err instanceof Error ? err.message : String(err),
  });
  activePort.close();
});
