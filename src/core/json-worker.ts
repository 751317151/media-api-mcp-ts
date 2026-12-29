import { parentPort, workerData } from 'node:worker_threads';

const { parse, value } = workerData;
parentPort?.postMessage(
  parse ? JSON.parse(Buffer.from(value).toString('utf8')) : Buffer.from(JSON.stringify(value)),
);
