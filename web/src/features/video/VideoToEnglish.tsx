import { useCallback, useEffect, useRef, useState } from 'react';
import { readPreference } from '../../lib/storage';

const FRAME_COUNT = 16;
const FEATURES_PER_FRAME = 154;
const CAPTURE_DURATION_MS = 3500;
const MAX_CAPTURE_FRAMES = 240;
const MAX_FRAME_WIDTH = 1280;
const MAX_FRAME_HEIGHT = 720;
const MIN_DETECTION_INTERVAL_MS = 1000 / 24;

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

type WorkerReply = {
  id: number;
  type: string;
  message?: string;
  features?: ArrayBuffer;
  handsDetected?: number;
  landmarks?: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  prediction?: Prediction;
};

type PendingRequest = {
  resolve: (reply: WorkerReply) => void;
  reject: (error: Error) => void;
};

type TimedFeatures = {
  timestampMs: number;
  features: Float32Array;
  handsDetected: number;
};

type CaptureSession = {
  startTimestampMs: number;
  endTimestampMs: number;
  startPresentedFrames: number;
  frames: TimedFeatures[];
  finishing: boolean;
};

const HAND_CONNECTIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

function sampleSequence(
  frames: TimedFeatures[],
  startTimestampMs: number,
  endTimestampMs: number,
): { features: Float32Array; handCounts: number[] } {
  if (!frames.length) throw new Error('No hand frames were captured. Keep your hands visible and try again.');
  const features = new Float32Array(FRAME_COUNT * FEATURES_PER_FRAME);
  const handCounts: number[] = [];
  let frameIndex = 0;

  for (let sampleIndex = 0; sampleIndex < FRAME_COUNT; sampleIndex += 1) {
    const targetTimestamp = startTimestampMs +
      ((endTimestampMs - startTimestampMs) * sampleIndex) / (FRAME_COUNT - 1);
    while (
      frameIndex + 1 < frames.length &&
      frames[frameIndex + 1].timestampMs <= targetTimestamp
    ) {
      frameIndex += 1;
    }
    const frame = frames[frameIndex];
    features.set(frame.features, sampleIndex * FEATURES_PER_FRAME);
    handCounts.push(frame.handsDetected);
  }
  return { features, handCounts };
}

function drawLandmarks(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  hands: WorkerReply['landmarks'],
): void {
  const context = canvas.getContext('2d');
  if (!context) return;

  const rect = canvas.getBoundingClientRect();
  const pixelRatio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(rect.width * pixelRatio));
  const height = Math.max(1, Math.round(rect.height * pixelRatio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  context.clearRect(0, 0, width, height);
  if (!video.videoWidth || !video.videoHeight || !hands?.length) return;

  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const offsetX = (width - video.videoWidth * scale) / 2;
  const offsetY = (height - video.videoHeight * scale) / 2;
  const colors = ['#56d6bd', '#ffcf70'];
  context.lineWidth = Math.max(2, 2 * pixelRatio);
  context.lineCap = 'round';
  context.lineJoin = 'round';

  hands.forEach((hand, handIndex) => {
    const point = (index: number) => ({
      x: offsetX + hand[index][0] * video.videoWidth * scale,
      y: offsetY + hand[index][1] * video.videoHeight * scale,
    });
    context.strokeStyle = colors[handIndex % colors.length];
    context.fillStyle = colors[handIndex % colors.length];
    context.beginPath();
    HAND_CONNECTIONS.forEach(([start, end]) => {
      const from = point(start);
      const to = point(end);
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
    });
    context.stroke();
    hand.forEach((_, index) => {
      const current = point(index);
      context.beginPath();
      context.arc(current.x, current.y, 3 * pixelRatio, 0, Math.PI * 2);
      context.fill();
    });
  });
}

export default function VideoToEnglish() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [cameraError, setCameraError] = useState('');
  const [videoReady, setVideoReady] = useState(false);
  const [workerReady, setWorkerReady] = useState(false);
  const [handsDetected, setHandsDetected] = useState(0);
  const [capturing, setCapturing] = useState(false);
  const [captureRemaining, setCaptureRemaining] = useState(CAPTURE_DURATION_MS / 1000);
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [prediction, setPrediction] = useState<Prediction | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraRequestRef = useRef<Promise<void> | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef(new Map<number, PendingRequest>());
  const requestIdRef = useRef(0);
  const workerReadyRef = useRef(false);
  const mountedRef = useRef(false);
  const captureRef = useRef<CaptureSession | null>(null);
  const captureTimerRef = useRef<number | undefined>(undefined);
  const countdownTimerRef = useRef<number | undefined>(undefined);
  const frameTaskRef = useRef<Promise<void> | null>(null);
  const recognizingRef = useRef(false);
  const lastTimestampRef = useRef(0);
  const lastPresentedFramesRef = useRef(0);
  const lastDetectionErrorRef = useRef(false);

  useEffect(() => {
    let active = true;
    void readPreference<string>('signvision.theme', 'light').then(value => {
      if (active && (value === 'light' || value === 'dark')) setTheme(value);
    });
    return () => {
      active = false;
    };
  }, []);

  const requestWorker = useCallback((
    type: string,
    payload: Record<string, unknown> = {},
    transfer: Transferable[] = [],
  ): Promise<WorkerReply> => {
    const worker = workerRef.current;
    if (!worker) return Promise.reject(new Error('The on-device recognizer is not available.'));
    const id = ++requestIdRef.current;
    return new Promise((resolve, reject) => {
      pendingRef.current.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, type, ...payload }, transfer);
      } catch (caught) {
        pendingRef.current.delete(id);
        reject(caught instanceof Error ? caught : new Error('The recognizer could not process this camera frame.'));
      }
    });
  }, []);

  const connectCamera = useCallback(async () => {
    setCameraError('');
    if (streamRef.current) return;
    if (cameraRequestRef.current) return cameraRequestRef.current;
    const request = (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('Camera access is not available in this browser.');
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } },
        });
        if (!mountedRef.current) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        streamRef.current = stream;
        setCameraStream(stream);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : 'Camera access was denied or unavailable.';
        if (mountedRef.current) setCameraError(message);
      }
    })();
    cameraRequestRef.current = request;
    try {
      await request;
    } finally {
      if (cameraRequestRef.current === request) cameraRequestRef.current = null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    mountedRef.current = true;
    const worker = new Worker(new URL('./video.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const request = pendingRef.current.get(event.data.id);
      if (!request) return;
      pendingRef.current.delete(event.data.id);
      if (event.data.type === 'error') {
        request.reject(new Error(event.data.message || 'On-device recognition failed.'));
      } else {
        request.resolve(event.data);
      }
    };
    worker.onerror = event => {
      const failure = new Error(event.message || 'The on-device recognition worker failed.');
      pendingRef.current.forEach(request => request.reject(failure));
      pendingRef.current.clear();
      if (active) setError(failure.message);
      worker.terminate();
      workerRef.current = null;
      workerReadyRef.current = false;
      if (active) setWorkerReady(false);
    };

    const baseUrl = new URL(import.meta.env.BASE_URL, window.location.href).toString();
    void requestWorker('init', { baseUrl })
      .then(() => {
        workerReadyRef.current = true;
        if (active) setWorkerReady(true);
      })
      .catch(caught => {
        if (active) {
          setError(caught instanceof Error ? caught.message : 'The recognizer could not be loaded.');
        }
      });
    void connectCamera();

    return () => {
      active = false;
      mountedRef.current = false;
      window.clearTimeout(captureTimerRef.current);
      window.clearInterval(countdownTimerRef.current);
      captureRef.current?.frames.splice(0);
      captureRef.current = null;
      streamRef.current?.getTracks().forEach(track => track.stop());
      streamRef.current = null;
      videoRef.current?.pause();
      if (videoRef.current) videoRef.current.srcObject = null;
      const currentWorker = workerRef.current;
      workerRef.current = null;
      currentWorker?.terminate();
      pendingRef.current.forEach(request => request.reject(new Error('Video recognition was cancelled.')));
      pendingRef.current.clear();
      workerReadyRef.current = false;
    };
  }, [connectCamera, requestWorker]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = cameraStream;
    if (cameraStream) {
      void video.play().catch(caught => {
        setError(caught instanceof Error ? caught.message : 'The live camera preview could not start.');
      });
    }
  }, [cameraStream]);

  const finishCapture = useCallback(async () => {
    const session = captureRef.current;
    if (!session || session.finishing) return;
    session.finishing = true;
    recognizingRef.current = true;
    setCapturing(false);
    setProcessing(true);
    setProgress('Finishing capture…');
    window.clearInterval(countdownTimerRef.current);
    window.clearTimeout(captureTimerRef.current);
    const totalFrames = Math.max(0, lastPresentedFramesRef.current - session.startPresentedFrames);

    try {
      await frameTaskRef.current;
      const sampled = sampleSequence(session.frames, session.startTimestampMs, session.endTimestampMs);
      session.frames.length = 0;
      captureRef.current = null;
      setProgress('Translating the sign…');
      const response = await requestWorker(
        'classify',
        {
          features: sampled.features.buffer,
          handCounts: sampled.handCounts,
          totalFrames,
          duration: CAPTURE_DURATION_MS / 1000,
        },
        [sampled.features.buffer],
      );
      if (!response.prediction) throw new Error('The recognizer did not return an English translation.');
      setPrediction(response.prediction);
      setProgress(response.prediction.statusMessage);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'On-device recognition failed.');
      setProgress('');
    } finally {
      if (captureRef.current === session) captureRef.current = null;
      session.frames.length = 0;
      recognizingRef.current = false;
      setProcessing(false);
    }
  }, [requestWorker]);

  useEffect(() => {
    if (!cameraStream || !workerReady) return;
    let active = true;
    let inFlight = false;
    let videoFrameCallbackId: number | undefined;
    let animationFrameId: number | undefined;
    let lastProcessWallTime = 0;
    let lastFallbackTimestamp = 0;
    let fallbackPresentedFrames = lastPresentedFramesRef.current;

    const processFrame = async (timestamp: number, presentedFrames: number, wallTime: number) => {
      if (!active || inFlight || recognizingRef.current) return;
      lastPresentedFramesRef.current = presentedFrames;
      if (wallTime - lastProcessWallTime < MIN_DETECTION_INTERVAL_MS) return;
      const video = videoRef.current;
      const canvas = frameCanvasRef.current ?? document.createElement('canvas');
      frameCanvasRef.current = canvas;
      if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;

      inFlight = true;
      lastProcessWallTime = wallTime;
      const timestampMs = Math.max(timestamp, lastTimestampRef.current + 0.001);
      lastTimestampRef.current = timestampMs;
      lastPresentedFramesRef.current = presentedFrames;
      const scale = Math.min(
        1,
        MAX_FRAME_WIDTH / video.videoWidth,
        MAX_FRAME_HEIGHT / video.videoHeight,
      );
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { alpha: false });

      const task = (async () => {
        if (!context) throw new Error('This browser could not prepare a camera frame.');
        context.setTransform(-1, 0, 0, 1, width, 0);
        context.drawImage(video, 0, 0, width, height);
        context.setTransform(1, 0, 0, 1, 0, 0);
        const bitmap = await createImageBitmap(canvas);
        const reply = await requestWorker('frame', { bitmap, timestampMs }, [bitmap]);
        if (!reply.features || reply.handsDetected === undefined || !reply.landmarks) {
          throw new Error('The hand tracker returned an incomplete frame.');
        }
        if (!active) return;
        setHandsDetected(reply.handsDetected);
        setVideoReady(true);
        const overlay = overlayRef.current;
        if (overlay) drawLandmarks(overlay, video, reply.landmarks);
        const capture = captureRef.current;
        if (
          capture &&
          timestampMs >= capture.startTimestampMs &&
          timestampMs <= capture.endTimestampMs &&
          capture.frames.length < MAX_CAPTURE_FRAMES
        ) {
          capture.frames.push({
            timestampMs,
            features: new Float32Array(reply.features),
            handsDetected: reply.handsDetected,
          });
        }
        lastDetectionErrorRef.current = false;
      })();
      frameTaskRef.current = task;
      try {
        await task;
      } catch (caught) {
        if (active && !lastDetectionErrorRef.current) {
          lastDetectionErrorRef.current = true;
          setError(caught instanceof Error ? caught.message : 'The hand tracker could not process this frame.');
        }
      } finally {
        if (frameTaskRef.current === task) frameTaskRef.current = null;
        inFlight = false;
      }
    };

    const schedule = () => {
      if (!active) return;
      const video = videoRef.current;
      if (!video) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        videoFrameCallbackId = video.requestVideoFrameCallback((now, metadata) => {
          lastPresentedFramesRef.current = metadata.presentedFrames;
          void processFrame(metadata.mediaTime * 1000, metadata.presentedFrames, now).finally(schedule);
        });
      } else {
        animationFrameId = window.requestAnimationFrame(now => {
          const currentTimestamp = video.currentTime * 1000;
          if (currentTimestamp > lastFallbackTimestamp) {
            lastFallbackTimestamp = currentTimestamp;
            fallbackPresentedFrames += 1;
            lastPresentedFramesRef.current = fallbackPresentedFrames;
            void processFrame(currentTimestamp, fallbackPresentedFrames, now).finally(schedule);
          } else {
            schedule();
          }
        });
      }
    };

    schedule();
    return () => {
      active = false;
      if (videoFrameCallbackId !== undefined) {
        videoRef.current?.cancelVideoFrameCallback(videoFrameCallbackId);
      }
      if (animationFrameId !== undefined) window.cancelAnimationFrame(animationFrameId);
      const canvas = overlayRef.current;
      const context = canvas?.getContext('2d');
      if (canvas && context) context.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [cameraStream, requestWorker, workerReady]);

  const startCapture = () => {
    if (!workerReady || !videoReady || !lastTimestampRef.current) return;
    window.clearTimeout(captureTimerRef.current);
    window.clearInterval(countdownTimerRef.current);
    setError('');
    setPrediction(null);
    setProgress('');
    const startTimestampMs = lastTimestampRef.current;
    captureRef.current = {
      startTimestampMs,
      endTimestampMs: startTimestampMs + CAPTURE_DURATION_MS,
      startPresentedFrames: lastPresentedFramesRef.current,
      frames: [],
      finishing: false,
    };
    setCaptureRemaining(CAPTURE_DURATION_MS / 1000);
    setCapturing(true);
    const startedAt = performance.now();
    countdownTimerRef.current = window.setInterval(() => {
      setCaptureRemaining(Math.max(0, CAPTURE_DURATION_MS / 1000 - (performance.now() - startedAt) / 1000));
    }, 100);
    captureTimerRef.current = window.setTimeout(() => void finishCapture(), CAPTURE_DURATION_MS);
  };

  const retry = () => {
    setPrediction(null);
    setError('');
    setProgress('');
  };

  const handStatus = !workerReady
    ? 'Loading on-device recognizer…'
    : cameraError
      ? 'Camera unavailable'
      : !cameraStream
        ? 'Connecting to camera…'
        : !videoReady
          ? 'Preparing live camera…'
          : handsDetected === 0
            ? 'Show your hands in the camera'
            : `${handsDetected} ${handsDetected === 1 ? 'hand' : 'hands'} tracked`;

  return (
    <main className={`app theme-${theme} video-app`}>
      <header className="topbar">
        <a className="brand" href="/" aria-label="SignVision home">
          <span className="brand-mark" aria-hidden="true">
            <picture>
              <source srcSet="/logo.webp" type="image/webp" />
              <img src="/logo.gif" alt="" width={36} height={36} />
            </picture>
          </span>
          <span><strong>SignVision</strong></span>
        </a>
        <nav className="feature-switch" aria-label="Translation mode">
          <a href="/">Text to Sign</a>
          <a className="selected" aria-current="page" href="/video-to-english">Sign to Text</a>
        </nav>
        <div className="header-actions" />
      </header>

      <section className="video-workspace">
        <div className="video-page-heading">
          <p className="eyebrow">ON-DEVICE SIGN RECOGNITION</p>
          <h1>Sign to English.</h1>
          <p>Show a sign to your camera. Your video stays on this device.</p>
        </div>

        <div className="video-layout">
          <section className="video-camera-column" aria-label="Live camera and hand tracking">
            <div className="video-camera-frame">
              <video
                ref={videoRef}
                className="video-live"
                autoPlay
                muted
                playsInline
                aria-label="Mirrored live camera preview"
                onLoadedMetadata={() => setVideoReady(false)}
              />
              <canvas ref={overlayRef} className="video-landmark-overlay" aria-hidden="true" />
              {!cameraStream && (
                <div className="video-camera-placeholder">
                  <span aria-hidden="true">◎</span>
                  <p>{cameraError || 'Connecting to your camera…'}</p>
                  {cameraError && <button className="secondary-button" type="button" onClick={() => void connectCamera()}>Try camera again</button>}
                </div>
              )}
              {cameraStream && videoReady && handsDetected === 0 && !capturing && (
                <div className="video-camera-hint">Keep your hands within the frame</div>
              )}
              {capturing && (
                <div className="video-countdown" role="status" aria-live="polite">
                  {Math.max(1, Math.ceil(captureRemaining - 0.5))}
                </div>
              )}
            </div>

            <div className="video-camera-status" role="status" aria-live="polite">
              <i className={handsDetected ? 'is-detected' : ''} aria-hidden="true" />
              <span>{handStatus}</span>
            </div>
            <button
              className="primary-button video-capture-button"
              type="button"
              onClick={startCapture}
              disabled={!workerReady || !videoReady || !lastTimestampRef.current || capturing || processing || Boolean(cameraError)}
            >
              {capturing
                ? `Capturing · ${Math.max(1, Math.ceil(captureRemaining - 0.5))}`
                : processing
                  ? <><span className="spinner" /> Translating…</>
                  : <>Start Capture <span aria-hidden="true">→</span></>}
            </button>
            <p className="video-privacy">Only temporary hand landmarks are held in memory. No video is recorded, uploaded, or saved.</p>
          </section>

          <section className="video-output-column" aria-label="English translation result">
            <p className="eyebrow">ENGLISH TRANSLATION</p>
            {prediction ? (
              <div className={`video-output ${prediction.status === 'UNCERTAIN' ? 'is-uncertain' : ''}`}>
                <strong>{prediction.englishText}</strong>
                <span className="video-output-sign">
                  {prediction.predictedSign === 'UNCERTAIN'
                    ? prediction.rawPredictedSign.replaceAll('_', ' ')
                    : prediction.predictedSign.replaceAll('_', ' ')}
                </span>
                <span className="video-output-meta">
                  {prediction.status === 'CONFIDENT'
                    ? `${(prediction.confidence * 100).toFixed(1)}% model confidence`
                    : prediction.statusMessage}
                  {' · '}{(prediction.handCoverage * 100).toFixed(0)}% hand coverage
                </span>
                <button className="secondary-button video-retry-button" type="button" onClick={retry}>Try Again</button>
              </div>
            ) : (
              <div className="video-output video-output-empty">
                {processing ? (
                  <><span className="spinner" /><p>{progress || 'Processing your gesture…'}</p></>
                ) : (
                  <><span className="video-output-mark" aria-hidden="true">✳</span><p>Your translation will appear here.</p></>
                )}
              </div>
            )}
            {error && <div className="error-box" role="alert">{error}</div>}
            {prediction?.status === 'UNCERTAIN' && (
              <p className="video-retry-guidance">Try again with your hands clearly visible and the full sign inside the frame.</p>
            )}
            <p className="video-model-note">Recognizes 23 trained ISL signs. Unfamiliar signs may be unclear.</p>
            <a className="video-text-link" href="/">Back to Text to ISL</a>
          </section>
        </div>
      </section>
    </main>
  );
}
