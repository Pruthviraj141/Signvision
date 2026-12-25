import { useCallback, useEffect, useRef, useState } from 'react';

const FRAME_COUNT = 16;
const FEATURES_PER_FRAME = 154;
const FRAME_RATE_ESTIMATE = 30;
const WINDOW_SECONDS = 3.5;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_FRAME_PIXELS = 1920 * 1080;

type VideoSource = { name: string; mirror: boolean };
type WorkerReply = {
  id: number;
  type: string;
  message?: string;
  features?: ArrayBuffer;
  handsDetected?: number;
  prediction?: Prediction;
};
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
type PendingRequest = {
  resolve: (reply: WorkerReply) => void;
  reject: (error: Error) => void;
};

function frameIndices(totalFrames: number, duration: number): number[] {
  if (totalFrames <= 0) throw new Error('The selected video has no decodable frames.');
  if (duration > WINDOW_SECONDS) {
    const windowFrames = Math.floor(WINDOW_SECONDS * FRAME_RATE_ESTIMATE);
    const start = Math.max(0, Math.floor((totalFrames - windowFrames) / 2));
    const end = Math.min(totalFrames, start + windowFrames);
    return Array.from({ length: FRAME_COUNT }, (_, index) =>
      Math.floor(start + ((end - 1 - start) * index) / (FRAME_COUNT - 1)),
    );
  }
  if (totalFrames >= FRAME_COUNT) {
    return Array.from({ length: FRAME_COUNT }, (_, index) =>
      Math.floor(((totalFrames - 1) * index) / (FRAME_COUNT - 1)),
    );
  }
  return Array.from({ length: FRAME_COUNT }, (_, index) => Math.min(index, totalFrames - 1));
}

function seek(video: HTMLVideoElement, time: number): Promise<void> {
  if (Math.abs(video.currentTime - time) < 0.001 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      video.removeEventListener('emptied', onEmptied);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('The browser could not decode a sampled video frame.'));
    };
    const onEmptied = () => {
      cleanup();
      reject(new Error('Video processing was cancelled.'));
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.addEventListener('emptied', onEmptied, { once: true });
    video.currentTime = time;
  });
}

export default function VideoToEnglish() {
  const [source, setSource] = useState<VideoSource | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordedSeconds, setRecordedSeconds] = useState(0);
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [prediction, setPrediction] = useState<Prediction | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef(new Map<number, PendingRequest>());
  const requestIdRef = useRef(0);
  const workerReadyRef = useRef(false);
  const recordingStartedAtRef = useRef(0);
  const recordTimerRef = useRef<number | undefined>(undefined);
  const recordingIntervalRef = useRef<number | undefined>(undefined);
  const previewUrlRef = useRef('');

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = cameraStream;
    if (cameraStream) {
      void video.play().catch(() => setError('The camera preview could not start.'));
    } else if (previewUrl) {
      video.src = previewUrl;
      video.load();
    } else {
      video.removeAttribute('src');
      video.load();
    }
  }, [cameraStream, previewUrl]);

  useEffect(() => () => {
    window.clearTimeout(recordTimerRef.current);
    window.clearInterval(recordingIntervalRef.current);
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null;
      recorder.stop();
    }
    streamRef.current?.getTracks().forEach(track => track.stop());
    videoRef.current?.pause();
    if (videoRef.current) {
      videoRef.current.srcObject = null;
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    const worker = workerRef.current;
    if (worker) {
      const id = ++requestIdRef.current;
      worker.onmessage = () => worker.terminate();
      worker.postMessage({ id, type: 'close' });
      window.setTimeout(() => worker.terminate(), 1000);
    }
    pendingRef.current.forEach(request => request.reject(new Error('Video processing was cancelled.')));
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    setCameraStream(null);
  }, []);

  const setVideoSource = useCallback((next: VideoSource & { blob: Blob }) => {
    stopCamera();
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    const url = URL.createObjectURL(next.blob);
    previewUrlRef.current = url;
    setPreviewUrl(url);
    setSource({ name: next.name, mirror: next.mirror });
    setPrediction(null);
    setError('');
  }, [stopCamera]);

  const getWorker = useCallback(() => {
    if (workerRef.current) return workerRef.current;
    const worker = new Worker(new URL('./video.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const request = pendingRef.current.get(event.data.id);
      if (!request) return;
      pendingRef.current.delete(event.data.id);
      if (event.data.type === 'error') request.reject(new Error(event.data.message || 'On-device recognition failed.'));
      else request.resolve(event.data);
    };
    worker.onerror = event => {
      const failure = new Error(event.message || 'The on-device recognition worker failed.');
      pendingRef.current.forEach(request => request.reject(failure));
      pendingRef.current.clear();
      worker.terminate();
      workerRef.current = null;
      workerReadyRef.current = false;
    };
    workerRef.current = worker;
    return worker;
  }, []);

  const requestWorker = useCallback(<T extends WorkerReply>(
    type: string,
    payload: Record<string, unknown> = {},
    transfer: Transferable[] = [],
  ) => {
    const worker = getWorker();
    const id = ++requestIdRef.current;
    return new Promise<T>((resolve, reject) => {
      pendingRef.current.set(id, { resolve: reply => resolve(reply as T), reject });
      try {
        worker.postMessage({ id, type, ...payload }, transfer);
      } catch (caught) {
        pendingRef.current.delete(id);
        reject(caught instanceof Error ? caught : new Error('The recognition worker could not receive the video frame.'));
      }
    });
  }, [getWorker]);

  const startCamera = async () => {
    setError('');
    setPrediction(null);
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = '';
    setPreviewUrl('');
    setSource(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access is not available in this browser.');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } },
      });
      streamRef.current = stream;
      setCameraStream(stream);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Camera access was denied or unavailable.');
    }
  };

  const startRecording = () => {
    const stream = streamRef.current;
    if (!stream) return;
    try {
      const preferredType = ['video/webm;codecs=vp8', 'video/webm']
        .find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, {
        ...(preferredType ? { mimeType: preferredType } : {}),
        videoBitsPerSecond: 1_000_000,
      });
      chunksRef.current = [];
      recorder.ondataavailable = event => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        window.clearTimeout(recordTimerRef.current);
        window.clearInterval(recordingIntervalRef.current);
        chunksRef.current = [];
        setError('The browser could not record the camera stream.');
        stopCamera();
        setRecording(false);
      };
      recorder.onstop = () => {
        window.clearTimeout(recordTimerRef.current);
        window.clearInterval(recordingIntervalRef.current);
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'video/webm' });
        chunksRef.current = [];
        if (!blob.size) {
          setError('The camera recording was empty. Try recording again.');
        } else if (blob.size > MAX_FILE_BYTES) {
          setError('The recording is too large to process. Record a shorter clip.');
        } else {
          setVideoSource({ blob, name: 'camera-recording.webm', mirror: true });
        }
        stopCamera();
        setRecording(false);
      };
      recorderRef.current = recorder;
      recordingStartedAtRef.current = Date.now();
      setRecordedSeconds(0);
      recorder.start(100);
      setRecording(true);
      recordingIntervalRef.current = window.setInterval(() => {
        setRecordedSeconds(Math.min(3.5, (Date.now() - recordingStartedAtRef.current) / 1000));
      }, 100);
      recordTimerRef.current = window.setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, 3500);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Camera recording could not start.');
    }
  };

  const stopRecording = () => {
    window.clearTimeout(recordTimerRef.current);
    window.clearInterval(recordingIntervalRef.current);
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
  };

  const chooseFile = (file?: File) => {
    if (!file) return;
    const extension = file.name.toLowerCase().split('.').pop();
    if (!['mp4', 'webm', 'mov', 'avi', 'mkv', 'quicktime'].includes(extension || '')) {
      setError('Choose an MP4, WebM, MOV, AVI, or MKV video.');
      return;
    }
    if (file.size === 0 || file.size > MAX_FILE_BYTES) {
      setError('Choose a non-empty video no larger than 50 MB.');
      return;
    }
    setVideoSource({
      blob: file,
      name: file.name,
      mirror: extension === 'webm',
    });
  };

  const translateVideo = async () => {
    const video = videoRef.current;
    if (!source || !video) return;
    setProcessing(true);
    setError('');
    setPrediction(null);
    try {
      setProgress('Loading the on-device recognizer…');
      if (!workerReadyRef.current) {
        const baseUrl = new URL(import.meta.env.BASE_URL, window.location.href).toString();
        await requestWorker('init', { baseUrl });
        workerReadyRef.current = true;
      }

      if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
        await new Promise<void>((resolve, reject) => {
          video.addEventListener('loadedmetadata', () => resolve(), { once: true });
          video.addEventListener('error', () => reject(new Error('This video format cannot be previewed by your browser.')), { once: true });
        });
      }
      if (!Number.isFinite(video.duration) || video.duration <= 0) {
        throw new Error('The video duration could not be read.');
      }
      if (video.videoWidth * video.videoHeight > MAX_FRAME_PIXELS) {
        throw new Error('Choose a video at 1080p or lower to keep on-device processing lightweight.');
      }

      const duration = video.duration;
      const totalFrames = Math.floor(duration * FRAME_RATE_ESTIMATE);
      const indices = frameIndices(totalFrames, duration);
      const frameData = new Float32Array(FRAME_COUNT * FEATURES_PER_FRAME);
      const handCounts: number[] = [];
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('This browser could not create a frame-processing canvas.');
      video.pause();

      for (let index = 0; index < indices.length; index += 1) {
        setProgress(`Analyzing sampled frame ${index + 1} of ${FRAME_COUNT}…`);
        await seek(video, Math.min(indices[index] / FRAME_RATE_ESTIMATE, Math.max(0, duration - 0.01)));
        context.save();
        if (source.mirror) {
          context.translate(video.videoWidth, 0);
          context.scale(-1, 1);
        }
        context.drawImage(video, 0, 0, video.videoWidth, video.videoHeight);
        context.restore();
        const bitmap = await createImageBitmap(canvas);
        const response = await requestWorker<WorkerReply>(
          'frame',
          { bitmap },
          [bitmap],
        );
        if (!response.features || response.handsDetected === undefined) {
          throw new Error('The recognizer returned an incomplete frame result.');
        }
        frameData.set(new Float32Array(response.features), index * FEATURES_PER_FRAME);
        handCounts.push(response.handsDetected);
      }

      setProgress('Classifying the 16-frame sequence…');
      const response = await requestWorker<WorkerReply>(
        'classify',
        {
          features: frameData.buffer,
          handCounts,
          totalFrames,
          duration: Math.round(duration * 1000) / 1000,
        },
        [frameData.buffer],
      );
      if (!response.prediction) throw new Error('The recognizer did not return a translation.');
      setPrediction(response.prediction);
      setProgress(response.prediction.statusMessage);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'On-device recognition failed.');
      setProgress('');
    } finally {
      setProcessing(false);
    }
  };

  return (
    <div className="video-panel">
      <div className="video-intro">
        <p>Recognize one of 23 supported signs in a short clip. Video and inference stay on this device.</p>
        <span>Up to 3.5 seconds · 1080p · 50 MB</span>
      </div>
      <div className="video-preview">
        {source || cameraStream ? (
          <video
            ref={videoRef}
            className={cameraStream ? 'camera-preview' : ''}
            controls={!cameraStream}
            muted
            playsInline
            preload="metadata"
            aria-label="Video preview"
          />
        ) : (
          <div className="video-placeholder"><span aria-hidden="true">▶</span><p>Record a clip or choose a video</p></div>
        )}
      </div>
      <div className="video-actions">
        {!cameraStream ? (
          <button className="secondary-button" type="button" onClick={() => void startCamera()} disabled={processing || recording}>
            Use camera
          </button>
        ) : recording ? (
          <button className="secondary-button recording-button" type="button" onClick={stopRecording}>
            Stop recording · {recordedSeconds.toFixed(1)}s
          </button>
        ) : (
          <button className="secondary-button" type="button" onClick={startRecording} disabled={processing}>
            Record 3.5-second clip
          </button>
        )}
        <button className="secondary-button" type="button" onClick={() => fileInputRef.current?.click()} disabled={processing || recording}>
          Choose video
        </button>
        <input
          ref={fileInputRef}
          className="sr-only"
          type="file"
          accept="video/mp4,video/webm,video/quicktime,video/x-msvideo,video/x-matroska"
          onChange={event => {
            chooseFile(event.target.files?.[0]);
            event.currentTarget.value = '';
          }}
        />
      </div>
      {source && (
        <div className="selected-video">
          <span>{source.name}</span>
          <button
            className="text-button"
            type="button"
            onClick={() => {
              stopCamera();
              if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
              previewUrlRef.current = '';
              setPreviewUrl('');
              setSource(null);
              setPrediction(null);
              setProgress('');
            }}
            disabled={processing}
          >
            Remove
          </button>
        </div>
      )}
      {source && (
        <button className="primary-button video-translate" type="button" onClick={() => void translateVideo()} disabled={processing || recording}>
          {processing ? <><span className="spinner" /> Processing on this device…</> : <>Translate to English <span aria-hidden="true">→</span></>}
        </button>
      )}
      {progress && <p className="video-progress" role="status" aria-live="polite">{progress}</p>}
      {error && <div className="error-box" role="alert">{error}</div>}
      {prediction && (
        <section className={`video-result ${prediction.status === 'UNCERTAIN' ? 'video-result-uncertain' : ''}`} aria-label="English translation">
          <span className="section-label">ENGLISH OUTPUT</span>
          <strong>{prediction.englishText}</strong>
          <span className="video-result-meta">
            {prediction.status === 'CONFIDENT'
              ? `${(prediction.confidence * 100).toFixed(1)}% confidence`
              : prediction.statusMessage}
            {' · '}{(prediction.handCoverage * 100).toFixed(0)}% hand coverage
          </span>
          <span className="video-result-sign">Recognized sign: {prediction.predictedSign === 'UNCERTAIN' ? prediction.rawPredictedSign.replaceAll('_', ' ') : prediction.predictedSign.replaceAll('_', ' ')}</span>
        </section>
      )}
      <p className="video-privacy">Your video is not uploaded or saved. Camera access ends when you leave this mode.</p>
    </div>
  );
}
