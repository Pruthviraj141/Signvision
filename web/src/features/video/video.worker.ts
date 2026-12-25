/// <reference lib="webworker" />

import { FilesetResolver, HandLandmarker, type HandLandmarkerResult } from '@mediapipe/tasks-vision';

const FRAME_COUNT = 16;
const FEATURES_PER_HAND = 77;
const FEATURES_PER_FRAME = FEATURES_PER_HAND * 2;
const FEATURE_COUNT = FRAME_COUNT * FEATURES_PER_FRAME;
const FINGERTIPS = [4, 8, 12, 16, 20];

type ClassifierModel = {
  classes: string[];
  mean: number[];
  scale: number[];
  coefficients: number[][];
  intercepts: number[];
  threshold: number;
  minimumHandCoverage: number;
  minimumLogitMargin: number;
  minimumWristMotion: number;
  sequenceLength: number;
  featuresPerFrame: number;
};

type Request =
  | { id: number; type: 'init'; baseUrl: string }
  | { id: number; type: 'frame'; bitmap: ImageBitmap; timestampMs: number }
  | { id: number; type: 'classify'; features: ArrayBuffer; handCounts: number[]; totalFrames: number; duration: number }
  | { id: number; type: 'close' };

type Prediction = {
  predictedSign: string;
  rawPredictedSign: string;
  englishText: string;
  confidence: number;
  status: 'CONFIDENT' | 'UNCERTAIN';
  rejectionReason: string;
  statusMessage: string;
  handCoverage: number;
  decisionMargin: number;
  wristMotion: number;
  runnerUp: { sign: string; probability: number };
  topCandidates: Array<{ sign: string; probability: number }>;
  temporalWindow: { durationSec: number; totalFrames: number; sequenceLength: number };
};

const phrases: Record<string, string> = {
  GOOD_MORNING: 'Good morning',
  GOOD_NIGHT: 'Good night',
  DO_YOU_UNDERSTAND: 'Do you understand',
  HOW_ARE_YOU: 'How are you',
  ITS_BEAUTIFUL_PLACE: "It's a beautiful place",
  LIKE_DANCE: 'I like to dance',
  WHAT_IS_YOUR_NAME: 'What is your name',
  HE_IS_FATHER: 'He is my father',
  NAMSATE: 'Namaste',
  HUSBAN: 'Husband',
  THANK_YOU: 'Thank you',
  PLEASE: 'Please',
  SORRY: 'Sorry',
  BROTHER: 'Brother',
  COLLEGE: 'College',
  MAN: 'Man',
  WOMEN: 'Woman',
  WORK: 'Work',
  SCHOOL: 'School',
  SHOP: 'Shop',
  SAD: 'Sad',
  YES: 'Yes',
  NO: 'No',
};

let landmarker: HandLandmarker | undefined;
let classifier: ClassifierModel | undefined;

function norm3(x: number, y: number, z: number): number {
  const xy = Math.fround(Math.fround(x * x) + Math.fround(y * y));
  return Math.fround(Math.sqrt(Math.fround(xy + Math.fround(z * z))));
}

function extractHand(landmarks: HandLandmarkerResult['landmarks'][number]): Float32Array {
  const coordinates = new Float32Array(landmarks.length * 3);
  landmarks.forEach((landmark, index) => {
    coordinates[index * 3] = landmark.x;
    coordinates[index * 3 + 1] = landmark.y;
    coordinates[index * 3 + 2] = landmark.z;
  });
  const result = new Float32Array(FEATURES_PER_HAND);
  const wrist = coordinates.subarray(0, 3);
  const middleMcp = coordinates.subarray(27, 30);
  const scale = Math.max(norm3(
    Math.fround(middleMcp[0] - wrist[0]),
    Math.fround(middleMcp[1] - wrist[1]),
    Math.fround(middleMcp[2] - wrist[2]),
  ), 1e-4);
  result[0] = 1;
  result[1] = wrist[0];
  result[2] = wrist[1];
  result[3] = wrist[2];
  result[4] = scale;

  for (let index = 0; index < landmarks.length; index += 1) {
    const offset = 5 + index * 3;
    result[offset] = Math.fround(Math.fround(coordinates[index * 3] - wrist[0]) / scale);
    result[offset + 1] = Math.fround(Math.fround(coordinates[index * 3 + 1] - wrist[1]) / scale);
    result[offset + 2] = Math.fround(Math.fround(coordinates[index * 3 + 2] - wrist[2]) / scale);
  }

  FINGERTIPS.forEach((tipIndex, index) => {
    const offset = tipIndex * 3;
    const distance = norm3(
      Math.fround(coordinates[offset] - wrist[0]),
      Math.fround(coordinates[offset + 1] - wrist[1]),
      Math.fround(coordinates[offset + 2] - wrist[2]),
    );
    result[68 + index] = distance / scale;
  });
  FINGERTIPS.slice(1).forEach((tipIndex, index) => {
    const tipOffset = tipIndex * 3;
    const thumbOffset = 4 * 3;
    const distance = norm3(
      Math.fround(coordinates[tipOffset] - coordinates[thumbOffset]),
      Math.fround(coordinates[tipOffset + 1] - coordinates[thumbOffset + 1]),
      Math.fround(coordinates[tipOffset + 2] - coordinates[thumbOffset + 2]),
    );
    result[73 + index] = distance / scale;
  });
  return result;
}

function extractFrame(result: HandLandmarkerResult): Float32Array {
  const features = new Float32Array(FEATURES_PER_FRAME);
  const detected = result.landmarks.length;
  if (!detected) return features;

  const slots: Array<number | undefined> = [undefined, undefined];
  if (detected === 1) {
    const category = result.handedness[0]?.[0]?.categoryName;
    const wristX = result.landmarks[0][0].x;
    slots[category === 'Left' ? 0 : category === 'Right' ? 1 : wristX < 0.5 ? 0 : 1] = 0;
  } else {
    const first = result.handedness[0]?.[0]?.categoryName;
    const second = result.handedness[1]?.[0]?.categoryName;
    if (first === 'Left' && second === 'Right') {
      slots[0] = 0;
      slots[1] = 1;
    } else if (first === 'Right' && second === 'Left') {
      slots[1] = 0;
      slots[0] = 1;
    } else if (result.landmarks[0][0].x <= result.landmarks[1][0].x) {
      slots[0] = 0;
      slots[1] = 1;
    } else {
      slots[1] = 0;
      slots[0] = 1;
    }
  }

  slots.forEach((handIndex, slotIndex) => {
    if (handIndex === undefined) return;
    features.set(extractHand(result.landmarks[handIndex]), slotIndex * FEATURES_PER_HAND);
  });
  return features;
}

async function initialize(baseUrl: string): Promise<void> {
  const modelUrl = new URL('models/sign_classifier.json', baseUrl);
  const modelResponse = await fetch(modelUrl);
  if (!modelResponse.ok) throw new Error(`Could not load the recognition model (HTTP ${modelResponse.status}).`);
  classifier = await modelResponse.json() as ClassifierModel;
  if (
    classifier.classes.length !== 23 ||
    classifier.mean.length !== FEATURE_COUNT ||
    classifier.scale.length !== FEATURE_COUNT ||
    classifier.coefficients.length !== 23 ||
    classifier.intercepts.length !== 23 ||
    classifier.sequenceLength !== FRAME_COUNT ||
    classifier.featuresPerFrame !== FEATURES_PER_FRAME
  ) {
    throw new Error('The downloaded recognition model has an unsupported format.');
  }

  const wasmFileset = await FilesetResolver.forVisionTasks(new URL('mediapipe/wasm/', baseUrl).toString(), true);
  landmarker = await HandLandmarker.createFromOptions(wasmFileset, {
    baseOptions: { modelAssetPath: new URL('models/hand_landmarker.task', baseUrl).toString() },
    runningMode: 'IMAGE',
    numHands: 2,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
}

function classify(features: Float32Array, handCounts: number[], totalFrames: number, duration: number): Prediction {
  const model = classifier;
  if (!model) throw new Error('The recognition model is not initialized.');
  if (features.length !== FEATURE_COUNT) throw new Error('The clip did not produce the expected 16-frame feature sequence.');

  const standardized = new Float64Array(FEATURE_COUNT);
  for (let index = 0; index < FEATURE_COUNT; index += 1) {
    standardized[index] = (features[index] - model.mean[index]) / model.scale[index];
  }

  const logits = model.coefficients.map((weights, classIndex) => {
    let value = model.intercepts[classIndex];
    for (let index = 0; index < FEATURE_COUNT; index += 1) value += weights[index] * standardized[index];
    return value;
  });
  const maxLogit = Math.max(...logits);
  const expLogits = logits.map(value => Math.exp(value - maxLogit));
  const sumExp = expLogits.reduce((sum, value) => sum + value, 0);
  const probabilities = expLogits.map(value => Math.round((value / sumExp) * 10000) / 10000);
  const sorted = model.classes
    .map((sign, index) => ({ sign, probability: probabilities[index] }))
    .sort((left, right) => right.probability - left.probability);
  const top = sorted[0];
  const runnerUp = sorted[1];
  const sortedLogits = [...logits].sort((left, right) => right - left);
  const margin = sortedLogits[0] - sortedLogits[1];
  const handCoverage = handCounts.filter(count => count > 0).length / FRAME_COUNT;
  let wristMotion = 0;
  for (const offset of [1, 78]) {
    const axisMeans = [0, 0, 0];
    for (let frame = 0; frame < FRAME_COUNT; frame += 1) {
      for (let axis = 0; axis < 3; axis += 1) axisMeans[axis] += features[frame * FEATURES_PER_FRAME + offset + axis] / FRAME_COUNT;
    }
    const axisStd = axisMeans.map((mean, axis) => {
      let variance = 0;
      for (let frame = 0; frame < FRAME_COUNT; frame += 1) {
        const difference = features[frame * FEATURES_PER_FRAME + offset + axis] - mean;
        variance += difference * difference / FRAME_COUNT;
      }
      return Math.sqrt(variance);
    });
    wristMotion = Math.max(wristMotion, axisStd.reduce((sum, value) => sum + value, 0) / 3);
  }

  let rejectionReason = 'ACCEPTED';
  let statusMessage = `Recognized '${top.sign}' with ${(top.probability * 100).toFixed(1)}% confidence`;
  if (handCoverage < model.minimumHandCoverage) {
    rejectionReason = 'INSUFFICIENT_HAND_COVERAGE';
    statusMessage = `Low hand detection coverage (${(handCoverage * 100).toFixed(1)}%)`;
  } else if (totalFrames < FRAME_COUNT) {
    rejectionReason = 'INSUFFICIENT_TEMPORAL_WINDOW';
    statusMessage = `Clip too short (${totalFrames} frames < ${FRAME_COUNT})`;
  } else if (model.minimumWristMotion > 0 && wristMotion < model.minimumWristMotion) {
    rejectionReason = 'INSUFFICIENT_MOTION';
    statusMessage = `Insufficient gesture movement (${wristMotion.toFixed(3)}) - hands stationary`;
  } else if (top.probability < model.threshold) {
    rejectionReason = 'LOW_CLASSIFIER_CONFIDENCE';
    statusMessage = `Low confidence (${(top.probability * 100).toFixed(1)}% < ${(model.threshold * 100).toFixed(1)}%)`;
  } else if (model.minimumLogitMargin > 0 && margin < model.minimumLogitMargin) {
    rejectionReason = 'LOW_DECISION_MARGIN';
    statusMessage = `Ambiguous gesture sequence (margin ${margin.toFixed(2)} < ${model.minimumLogitMargin.toFixed(2)})`;
  }

  const accepted = rejectionReason === 'ACCEPTED';
  return {
    predictedSign: accepted ? top.sign : 'UNCERTAIN',
    rawPredictedSign: top.sign,
    englishText: accepted ? phrases[top.sign] ?? top.sign.replaceAll('_', ' ').toLowerCase().replace(/\b\w/g, char => char.toUpperCase()) : 'UNCLEAR SIGN SEQUENCE',
    confidence: top.probability,
    status: accepted ? 'CONFIDENT' : 'UNCERTAIN',
    rejectionReason,
    statusMessage,
    handCoverage: Math.round(handCoverage * 1000) / 1000,
    decisionMargin: Math.round(margin * 10000) / 10000,
    wristMotion: Math.round(wristMotion * 10000) / 10000,
    runnerUp: { sign: runnerUp.sign, probability: runnerUp.probability },
    topCandidates: sorted.slice(0, 5).map(({ sign, probability }) => ({ sign, probability })),
    temporalWindow: {
      durationSec: duration,
      totalFrames,
      sequenceLength: FRAME_COUNT,
    },
  };
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const message = event.data;
  try {
    if (message.type === 'init') {
      await initialize(message.baseUrl);
      self.postMessage({ id: message.id, type: 'ready' });
    } else if (message.type === 'frame') {
      if (!landmarker) throw new Error('The hand detector is not initialized.');
      const { bitmap } = message;
      try {
        const result = landmarker.detect(bitmap);
        const features = extractFrame(result);
        const landmarks = result.landmarks.map(hand =>
          hand.map(landmark => [landmark.x, landmark.y] as const),
        );
        self.postMessage(
          {
            id: message.id,
            type: 'frame',
            timestampMs: message.timestampMs,
            features: features.buffer,
            handsDetected: result.landmarks.length,
            landmarks,
          },
          { transfer: [features.buffer] },
        );
      } finally {
        bitmap.close();
      }
    } else if (message.type === 'classify') {
      const features = new Float32Array(message.features);
      const prediction = classify(features, message.handCounts, message.totalFrames, message.duration);
      self.postMessage({ id: message.id, type: 'prediction', prediction });
    } else {
      landmarker?.close();
      landmarker = undefined;
      classifier = undefined;
      self.postMessage({ id: message.id, type: 'closed' });
    }
  } catch (error) {
    self.postMessage({
      id: message.id,
      type: 'error',
      message: error instanceof Error ? error.message : 'On-device recognition failed.',
    });
  }
};
