import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(scriptDir, '..');
const repoDir = path.resolve(webDir, '..');
const exporter = path.join(repoDir, 'tools/export_browser_classifier.py');
const pythonCandidates = [
  process.env.PYTHON,
  path.join(repoDir, '.venv/bin/python'),
  'python3',
].filter((value, index, values) => value && values.indexOf(value) === index);

let exportResult;
for (const python of pythonCandidates) {
  exportResult = spawnSync(python, [exporter], { stdio: 'inherit' });
  if (exportResult.status === 0) break;
  if (exportResult.error?.code !== 'ENOENT') {
    throw exportResult.error ?? new Error(`Classifier export failed using ${python}.`);
  }
}
if (exportResult?.status !== 0) {
  throw new Error('Could not export the trained classifier. Set PYTHON to an interpreter with joblib and scikit-learn.');
}

const publicDir = path.join(webDir, 'public');
const modelsDir = path.join(publicDir, 'models');
const wasmSource = path.join(webDir, 'node_modules/@mediapipe/tasks-vision/wasm');
const wasmTarget = path.join(publicDir, 'mediapipe/wasm');
const modelSource = path.join(repoDir, 'signvision_isl_inference_bundle/models/hand_landmarker.task');

mkdirSync(modelsDir, { recursive: true });
mkdirSync(wasmTarget, { recursive: true });
copyFileSync(modelSource, path.join(modelsDir, 'hand_landmarker.task'));

for (const filename of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) {
  rmSync(path.join(wasmTarget, filename), { force: true });
}

for (const filename of readdirSync(wasmSource)) {
  if (/^vision_wasm_module_internal\.(js|wasm)$/.test(filename)) {
    copyFileSync(path.join(wasmSource, filename), path.join(wasmTarget, filename));
  }
}

for (const filename of ['LICENSE', 'NOTICE']) {
  copyFileSync(
    path.join(webDir, 'node_modules/@mediapipe/tasks-vision', filename),
    path.join(publicDir, 'mediapipe', filename),
  );
}
