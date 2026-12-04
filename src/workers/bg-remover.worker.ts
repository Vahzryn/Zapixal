import {
  BG_MODEL_CONFIGS,
  type BgModelQuality,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
  type ExecutionBackend,
} from '../features/background-remover/types';

let modelInstance: any = null;
let processorInstance: any = null;
let currentLoadedBackend: ExecutionBackend | null = null;
let currentLoadedModelId: string | null = null;
let currentActiveOperationId: string | null = null;
let isCancelled = false;
const failedWebGpuModels = new Set<string>();
let inFlightLoad: { key: string; promise: Promise<any> } | null = null;

/**
 * Detects WebAssembly SIMD support by validating a minimal SIMD magic bytes probe.
 */
async function detectWasmSimd(): Promise<boolean> {
  try {
    // Minimal WASM module that uses i32x4.add (a SIMD operation)
    const simdProbe = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03,
      0x02, 0x01, 0x00, 0x0a, 0x0a, 0x01, 0x08, 0x00,
      0xfd, 0x0f, 0xfd, 0x0f, 0xfd, 0xfe, 0x01, 0x0b,
    ]);
    return WebAssembly.validate(simdProbe);
  } catch {
    return false;
  }
}

/**
 * Creates a timeout promise that rejects after `ms` milliseconds.
 */
function createTimeout(ms: number, label: string): Promise<never> {
  return new Promise((_, reject) =>
    setTimeout(
      () => reject(new Error(`${label} timed out after ${ms / 1000}s. Check your internet connection and try again.`)),
      ms
    )
  );
}

/**
 * Checks whether the WebGPU adapter supports enough storage buffers per shader stage
 * for the given model (BiRefNet Lite 512 requires >= 17).
 */
async function checkWebGpuModelSupport(minStorageBuffers: number): Promise<boolean> {
  try {
    const gpu = typeof navigator !== 'undefined' ? (navigator as any).gpu : undefined;
    if (!gpu || typeof gpu.requestAdapter !== 'function') return false;
    const adapter = await gpu.requestAdapter();
    if (!adapter?.limits) return false;
    const maxBuffers = adapter.limits.maxStorageBuffersPerShaderStage ?? 0;
    return maxBuffers >= minStorageBuffers;
  } catch {
    return false;
  }
}

/**
 * Lazily loads transformers.js and instantiates the requested segmentation model.
 * Supports U²-NetP (default fast) and BiRefNet Lite 512 FP16 (optional HQ).
 */
async function loadSegmentationModel(
  backend: ExecutionBackend = 'webgpu',
  modelQuality: BgModelQuality = 'standard',
  operationId: string
): Promise<{ model: any; processor: any; backendUsed: ExecutionBackend; config: (typeof BG_MODEL_CONFIGS)[BgModelQuality] }> {
  const config = BG_MODEL_CONFIGS[modelQuality] || BG_MODEL_CONFIGS.standard;
  let effectiveBackend: ExecutionBackend =
    backend === 'webgpu' && failedWebGpuModels.has(config.modelId) ? 'wasm' : backend;

  if (effectiveBackend === 'webgpu' && modelQuality === 'hq') {
    const supportsBiRefNetWebGpu = await checkWebGpuModelSupport(17);
    if (!supportsBiRefNetWebGpu) {
      failedWebGpuModels.add(config.modelId);
      effectiveBackend = 'wasm';
    }
  }

  if (
    modelInstance &&
    processorInstance &&
    currentLoadedBackend === effectiveBackend &&
    currentLoadedModelId === config.modelId
  ) {
    return { model: modelInstance, processor: processorInstance, backendUsed: effectiveBackend, config };
  }

  const loadKey = `${config.modelId}:${effectiveBackend}`;
  if (inFlightLoad && inFlightLoad.key === loadKey) {
    return inFlightLoad.promise;
  }

  const loadPromise = (async () => {
    // Dispose previous instance if backend or model switched
    if (modelInstance) {
      try {
        if (typeof modelInstance.dispose === 'function') {
          await modelInstance.dispose();
        }
      } catch {
        // Ignore disposal errors
      }
      modelInstance = null;
      processorInstance = null;
      currentLoadedModelId = null;
      currentLoadedBackend = null;
    }

    postResponse({
      type: 'PROGRESS',
      operationId,
      stage: 'downloading-model',
      progress: 5,
      message: 'Downloading model for first use…',
    });

  const { AutoModel, AutoImageProcessor, env } = await import('@huggingface/transformers');

  // Detect mobile context for conservative threading
  const isMobile = typeof self !== 'undefined' &&
    /Mobi|Android|iPhone|iPad|iPod/i.test((self as any).navigator?.userAgent || '');

  // Detect SIMD support for WASM thread configuration
  const hasSimd = await detectWasmSimd();

  // Configure browser environment flags
  env.allowLocalModels = false;
  env.useBrowserCache = true;

  // Guard WASM thread and environment configuration
  const hasCrossOriginIsolation =
    typeof self !== 'undefined' && (self as any).crossOriginIsolated === true;
  try {
    if (env.backends?.onnx?.wasm) {
      // Multi-threaded WASM requires SharedArrayBuffer (crossOriginIsolated) and SIMD
      if (isMobile || !hasSimd || !hasCrossOriginIsolation) {
        (env.backends.onnx.wasm as any).proxy = false;
        (env.backends.onnx.wasm as any).numThreads = 1;
      } else {
        (env.backends.onnx.wasm as any).numThreads = Math.min(
          typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 1) : 1,
          2
        );
      }
    }
  } catch {
    // If env.backends config fails, proceed — transformers.js will use defaults
  }

  const fileProgressMap = new Map<string, { loaded: number; total: number; percent: number }>();
  let lastReportedTime = 0;

  const progressCallback = (p: any) => {
    if (isCancelled || currentActiveOperationId !== operationId) return;

    if (p.status === 'progress' && typeof p.progress === 'number') {
      const fileName = p.file || 'model_weights';
      fileProgressMap.set(fileName, {
        loaded: p.loaded || 0,
        total: p.total || config.expectedBytes,
        percent: p.progress,
      });

      let totalLoaded = 0;
      let totalExpected = 0;
      for (const entry of fileProgressMap.values()) {
        totalLoaded += entry.loaded;
        totalExpected += entry.total;
      }

      if (totalExpected === 0) {
        totalExpected = config.expectedBytes;
      }

      const globalPct = Math.min(100, Math.max(0, Math.round((totalLoaded / totalExpected) * 100)));
      const scaledUiPct = Math.min(75, Math.max(5, 5 + Math.round((globalPct * 70) / 100)));

      const now = performance.now();
      if (now - lastReportedTime > 80 || globalPct >= 99 || globalPct <= 5) {
        lastReportedTime = now;
        postResponse({
          type: 'PROGRESS',
          operationId,
          stage: 'downloading-model',
          progress: scaledUiPct,
          message: `Downloading model for first use (${globalPct}%)…`,
          bytesLoaded: totalLoaded,
          bytesTotal: totalExpected,
        });
      }
    } else if (p.status === 'ready' || p.status === 'done') {
      postResponse({
        type: 'PROGRESS',
        operationId,
        stage: 'initializing-backend',
        progress: 75,
        message: 'Preparing background removal…',
      });
    }
  };

  let actualBackend = effectiveBackend;
  let model: any = null;
  let processor: any = null;

  // Load image processor with its own error context
  try {
    processor = await Promise.race([
      AutoImageProcessor.from_pretrained(config.modelId, { progress_callback: progressCallback }),
      createTimeout(90_000, 'Processor download'),
    ]);
  } catch (procErr: any) {
    const rawMsg = procErr?.message || String(procErr);
    const friendlyMsg = rawMsg.includes('timed out')
      ? rawMsg
      : rawMsg.includes('Failed to fetch') || rawMsg.includes('NetworkError')
      ? 'Unable to download AI model config. Please check your internet connection and try again.'
      : `Failed to load model processor: ${rawMsg}`;
    throw new Error(friendlyMsg);
  }

  const modelTimeoutMs = modelQuality === 'hq' ? 180_000 : 120_000;

  // Helper: attempt model load with a specific device
  async function attemptModelLoad(device: 'webgpu' | 'wasm', label: string): Promise<any> {
    postResponse({
      type: 'PROGRESS',
      operationId,
      stage: 'initializing-backend',
      progress: 78,
      message: 'Preparing background removal…',
    });
    return Promise.race([
      AutoModel.from_pretrained(config.modelId, {
        device,
        dtype: config.dtype,
        progress_callback: progressCallback,
      }),
      createTimeout(modelTimeoutMs, `${label} model initialization`),
    ]);
  }

  // Primary attempt
  try {
    model = await attemptModelLoad(
      effectiveBackend === 'webgpu' ? 'webgpu' : 'wasm',
      effectiveBackend === 'webgpu' ? 'WebGPU' : 'WASM'
    );
    actualBackend = effectiveBackend;
  } catch (primaryErr: any) {
    const primaryMsg = primaryErr?.message || String(primaryErr);
    console.warn(`[bg-remover] Primary backend (${effectiveBackend}) failed:`, primaryMsg);

    // First fallback: switch to WASM if WebGPU failed
    if (effectiveBackend === 'webgpu') {
      failedWebGpuModels.add(config.modelId);
      postResponse({
        type: 'PROGRESS',
        operationId,
        stage: 'initializing-backend',
        progress: 78,
        message: 'Preparing background removal…',
      });
      try {
        model = await attemptModelLoad('wasm', 'WASM');
        actualBackend = 'wasm';
      } catch (wasmErr: any) {
        // Second fallback: single-threaded WASM (for constrained devices)
        console.warn('[bg-remover] Multi-threaded WASM failed, trying single-threaded:', wasmErr?.message);
        postResponse({
          type: 'PROGRESS',
          operationId,
          stage: 'initializing-backend',
          progress: 79,
          message: 'Preparing background removal…',
        });
        try {
          if (env.backends?.onnx?.wasm) {
            (env.backends.onnx.wasm as any).numThreads = 1;
            (env.backends.onnx.wasm as any).proxy = false;
          }
          model = await attemptModelLoad('wasm', 'WASM (single-thread)');
          actualBackend = 'wasm';
        } catch (finalErr: any) {
          const rawMsg = finalErr?.message || String(finalErr);
          const friendlyMsg = rawMsg.includes('timed out')
            ? rawMsg
            : rawMsg.includes('Failed to fetch') || rawMsg.includes('NetworkError')
            ? 'Unable to download the model. Please check your internet connection and try again.'
            : rawMsg.includes('memory') || rawMsg.includes('OOM') || rawMsg.includes('allocation')
            ? 'Not enough device memory to run this model. Try Fast mode or close other browser tabs and retry.'
            : `Failed to load background removal model: ${rawMsg}`;
          throw new Error(friendlyMsg);
        }
      }
    } else {
      // WASM primary failed: try single-threaded WASM fallback
      console.warn('[bg-remover] WASM multi-thread failed, trying single-threaded:', primaryMsg);
      postResponse({
        type: 'PROGRESS',
        operationId,
        stage: 'initializing-backend',
        progress: 79,
        message: 'Preparing background removal…',
      });
      try {
        if (env.backends?.onnx?.wasm) {
          (env.backends.onnx.wasm as any).numThreads = 1;
          (env.backends.onnx.wasm as any).proxy = false;
        }
        model = await attemptModelLoad('wasm', 'WASM (single-thread)');
        actualBackend = 'wasm';
      } catch (finalErr: any) {
        const rawMsg = finalErr?.message || String(finalErr);
        const friendlyMsg = rawMsg.includes('timed out')
          ? rawMsg
          : rawMsg.includes('Failed to fetch') || rawMsg.includes('NetworkError')
          ? 'Unable to download the model. Please check your internet connection and try again.'
          : rawMsg.includes('memory') || rawMsg.includes('OOM') || rawMsg.includes('allocation')
          ? 'Not enough device memory to run this model. Try Fast mode or close other browser tabs and retry.'
          : `Failed to load background removal model: ${rawMsg}`;
        throw new Error(friendlyMsg);
      }
    }
  }

  modelInstance = model;
  processorInstance = processor;
  currentLoadedBackend = actualBackend;
  currentLoadedModelId = config.modelId;

  return { model, processor, backendUsed: actualBackend, config };
  })();

  inFlightLoad = { key: loadKey, promise: loadPromise };
  try {
    return await loadPromise;
  } finally {
    if (inFlightLoad?.promise === loadPromise) {
      inFlightLoad = null;
    }
  }
}

/**
 * Runs segmentation inference on input image data.
 */
async function runInference(
  imageDataOrBitmap: ImageBitmap | ImageData,
  targetWidth: number,
  targetHeight: number,
  backend: ExecutionBackend = 'webgpu',
  modelQuality: BgModelQuality = 'standard',
  operationId: string
) {
  currentActiveOperationId = operationId;
  isCancelled = false;

  const { model, processor, backendUsed, config } = await loadSegmentationModel(
    backend,
    modelQuality,
    operationId
  );

  if (isCancelled || currentActiveOperationId !== operationId) {
    return;
  }

  const inferStartTime = performance.now();

  postResponse({
    type: 'PROGRESS',
    operationId,
    stage: 'inferring',
    progress: 85,
    message: 'Removing background…',
  });

  const { RawImage } = await import('@huggingface/transformers');

  // Convert input to RawImage for Transformers.js processor
  let rawImage: any;
  if ('data' in imageDataOrBitmap) {
    // ImageData
    rawImage = new RawImage(
      imageDataOrBitmap.data,
      imageDataOrBitmap.width,
      imageDataOrBitmap.height,
      4
    );
  } else {
    // ImageBitmap - draw to an OffscreenCanvas to get Uint8ClampedArray
    const offscreen = new OffscreenCanvas(imageDataOrBitmap.width, imageDataOrBitmap.height);
    const ctx = offscreen.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Could not create OffscreenCanvas 2D context in worker');
    }
    ctx.drawImage(imageDataOrBitmap, 0, 0);
    const imgData = ctx.getImageData(0, 0, imageDataOrBitmap.width, imageDataOrBitmap.height);
    rawImage = new RawImage(imgData.data, imgData.width, imgData.height, 4);

    // Close bitmap as soon as drawn
    try {
      imageDataOrBitmap.close();
    } catch {
      // Ignore
    }
  }

  if (isCancelled || currentActiveOperationId !== operationId) {
    return;
  }

  // Preprocess image
  const imageInputs = await processor(rawImage);

  if (isCancelled || currentActiveOperationId !== operationId) {
    return;
  }

  let activeModel = model;
  let activeBackend = backendUsed;

  // Run model inference using the ONNX session's declared input tensor name
  let inputName = activeModel.sessions?.model?.inputNames?.[0] || 'pixel_values';
  let outputs: Record<string, any>;
  try {
    outputs = await activeModel({ [inputName]: imageInputs.pixel_values });
  } catch (inferErr: any) {
    const errMsg = inferErr?.message || String(inferErr);
    if (activeBackend === 'webgpu' && !isCancelled && currentActiveOperationId === operationId) {
      failedWebGpuModels.add(config.modelId);
      console.warn('[bg-remover] WebGPU inference failed, falling back to WASM:', errMsg);
      postResponse({
        type: 'PROGRESS',
        operationId,
        stage: 'initializing-backend',
        progress: 80,
        message: 'Preparing background removal…',
      });

      // Dispose WebGPU session before loading WASM session (reuses cached model weights)
      try {
        if (typeof activeModel.dispose === 'function') {
          await activeModel.dispose();
        }
      } catch {
        // Ignore disposal errors
      }
      modelInstance = null;
      processorInstance = null;
      currentLoadedBackend = null;
      currentLoadedModelId = null;

      let wasmLoaded;
      try {
        wasmLoaded = await loadSegmentationModel('wasm', modelQuality, operationId);
      } catch (wasmLoadErr: any) {
        throw new Error(wasmLoadErr?.message || 'Fallback processing failed to initialize.');
      }
      if (isCancelled || currentActiveOperationId !== operationId) {
        return;
      }
      activeModel = wasmLoaded.model;
      activeBackend = wasmLoaded.backendUsed;
      inputName = activeModel.sessions?.model?.inputNames?.[0] || 'pixel_values';

      postResponse({
        type: 'PROGRESS',
        operationId,
        stage: 'inferring',
        progress: 85,
        message: 'Removing background…',
      });
      try {
        outputs = await activeModel({ [inputName]: imageInputs.pixel_values });
      } catch (wasmInferErr: any) {
        throw new Error(wasmInferErr?.message || 'Background removal failed during fallback processing.');
      }
    } else {
      throw inferErr;
    }
  }

  if (isCancelled || currentActiveOperationId !== operationId) {
    return;
  }

  postResponse({
    type: 'PROGRESS',
    operationId,
    stage: 'compositing',
    progress: 95,
    message: 'Preparing your download…',
  });

  // Output mask processing:
  // - U²-NetP outputs '1959' [1, 1, 320, 320] probabilities in [0, 1] with bottom/right padding
  // - BiRefNet Lite 512 outputs 'output_image' [1, 1, 512, 512] raw logits requiring sigmoid
  const outputName = activeModel.sessions?.model?.outputNames?.[0] || Object.keys(outputs)[0];
  const maskTensor = outputs[outputName];
  const [, , outH, outW] = maskTensor.dims;
  const rawMaskData = maskTensor.data as Float32Array;

  let cropH = outH;
  let cropW = outW;
  const reshaped = imageInputs.reshaped_input_sizes?.[0];
  if (reshaped && reshaped[0] > 0 && reshaped[1] > 0 && reshaped[0] <= outH && reshaped[1] <= outW) {
    cropH = reshaped[0];
    cropW = reshaped[1];
  }

  const maskBytes = new Uint8Array(cropW * cropH);
  const useSigmoid = config.postprocess === 'sigmoid';
  for (let y = 0; y < cropH; y++) {
    const srcRowOffset = y * outW;
    const dstRowOffset = y * cropW;
    for (let x = 0; x < cropW; x++) {
      let val = rawMaskData[srcRowOffset + x];
      if (useSigmoid) {
        val = 1 / (1 + Math.exp(-val));
      }
      maskBytes[dstRowOffset + x] = Math.max(0, Math.min(255, Math.round(val * 255)));
    }
  }

  const maskRaw = await new RawImage(maskBytes, cropW, cropH, 1).resize(targetWidth, targetHeight);

  const inferenceTimeMs = Math.round(performance.now() - inferStartTime);

  // Extract raw mask byte buffer
  // maskRaw.data is Uint8ClampedArray / Uint8Array representing grayscale pixels
  const maskArray = maskRaw.data;
  const maskBuffer = maskArray.buffer.slice(
    maskArray.byteOffset,
    maskArray.byteOffset + maskArray.byteLength
  );

  postResponse(
    {
      type: 'SUCCESS',
      operationId,
      maskBuffer,
      maskWidth: targetWidth,
      maskHeight: targetHeight,
      backendUsed: activeBackend,
      inferenceTimeMs,
    },
    [maskBuffer] // Transferable ArrayBuffer
  );
}

function postResponse(message: WorkerOutboundMessage, transfer?: Transferable[]) {
  if (transfer && transfer.length > 0) {
    self.postMessage(message, { transfer });
  } else {
    self.postMessage(message);
  }
}

// Global worker listener
self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  if (!msg) return;

  switch (msg.type) {
    case 'INIT': {
      try {
        currentActiveOperationId = msg.operationId;
        isCancelled = false;
        await loadSegmentationModel(msg.backend || 'webgpu', msg.modelQuality || 'standard', msg.operationId);
        postResponse({
          type: 'PROGRESS',
          operationId: msg.operationId,
          stage: 'completed',
          progress: 100,
          message: 'Model ready for inference.',
        });
      } catch (err: any) {
        postResponse({
          type: 'ERROR',
          operationId: msg.operationId,
          error: err?.message || 'Failed to initialize segmentation worker.',
        });
      }
      break;
    }

    case 'INFER': {
      const input = msg.imageBitmap || msg.imageData;
      if (!input) {
        postResponse({
          type: 'ERROR',
          operationId: msg.operationId,
          error: 'No image input provided for inference.',
        });
        return;
      }

      try {
        await runInference(
          input,
          msg.targetWidth,
          msg.targetHeight,
          msg.backend || 'webgpu',
          msg.modelQuality || 'standard',
          msg.operationId
        );
      } catch (err: any) {
        if (currentActiveOperationId === msg.operationId && !isCancelled) {
          postResponse({
            type: 'ERROR',
            operationId: msg.operationId,
            error: err?.message || 'Background removal inference failed.',
          });
        }
      }
      break;
    }

    case 'CANCEL': {
      if (currentActiveOperationId === msg.operationId) {
        isCancelled = true;
      }
      break;
    }

    case 'DISPOSE': {
      isCancelled = true;
      if (modelInstance) {
        try {
          if (typeof modelInstance.dispose === 'function') {
            modelInstance.dispose();
          }
        } catch {
          // Ignore
        }
        modelInstance = null;
        processorInstance = null;
      }
      currentLoadedBackend = null;
      currentLoadedModelId = null;
      break;
    }
  }
};
