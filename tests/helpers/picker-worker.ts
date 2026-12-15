import { parentPort, workerData } from 'node:worker_threads';
import { createPicker } from '../../src/engine/picker.ts';

const { shared, flag, count } = workerData as { shared: SharedArrayBuffer; flag: SharedArrayBuffer; count: number };
const picker = createPicker('sequential', count, 0, shared);
const gate = new Int32Array(flag);

// Start barrier: report ready, then block until the parent releases every worker at once.
parentPort!.postMessage({ ready: true });
Atomics.wait(gate, 0, 0);

const got: number[] = [];
let sink = 0;
for (let i = picker.next(); i !== undefined; i = picker.next()) {
  got.push(i);
  // A little busy work per pick so one worker cannot drain everything before the others wake.
  for (let k = 0; k < 200; k++) sink = (sink + Math.imul(k, i)) | 0;
}
parentPort!.postMessage({ done: got, sink });
