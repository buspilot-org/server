/** Runs inspectZip on the zip it is given and sends back the summary (inspect.ts). */
import { parentPort, workerData } from 'node:worker_threads';
import { inspectZip } from './inspect.ts';

const zip = workerData as Uint8Array;
// A view on the bytes the worker was given, not a copy.
parentPort?.postMessage(inspectZip(Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength)));
