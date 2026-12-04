import { TargetFormat, ImageFileItem, ImageDimensions } from '../../types';

export type DevicePerformanceTier = 'high' | 'balanced' | 'constrained';
export type ExecutionBackend = 'webgpu' | 'wasm';
export type BackgroundMode = 'transparent' | 'color' | 'blur';
export type BgTargetFormat = TargetFormat;
export type BgModelQuality = 'standard' | 'hq';

export interface BgModelConfig {
  quality: BgModelQuality;
  modelId: string;
  name: string;
  shortLabel: string;
  dtype: 'fp32' | 'fp16';
  approxSizeLabel: string;
  expectedBytes: number;
  minInferenceResolution: number;
  licenseName: string;
  licenseUrl: string;
  postprocess: 'probability' | 'sigmoid';
}

export const BG_MODEL_CONFIGS: Record<BgModelQuality, BgModelConfig> = {
  standard: {
    quality: 'standard',
    modelId: 'BritishWerewolf/U-2-Netp',
    name: 'U²-NetP',
    shortLabel: 'Standard (Fast)',
    dtype: 'fp32',
    approxSizeLabel: '~4.6 MB',
    expectedBytes: 4_575_687,
    minInferenceResolution: 320,
    licenseName: 'Apache 2.0',
    licenseUrl: 'https://huggingface.co/BritishWerewolf/U-2-Netp',
    postprocess: 'probability',
  },
  hq: {
    quality: 'hq',
    modelId: 'h143N/birefnet-lite-512-chunked',
    name: 'BiRefNet Lite 512',
    shortLabel: 'High Quality',
    dtype: 'fp16',
    approxSizeLabel: '~96 MB',
    expectedBytes: 100_426_675,
    minInferenceResolution: 512,
    licenseName: 'MIT',
    licenseUrl: 'https://huggingface.co/h143N/birefnet-lite-512-chunked/blob/main/LICENSE',
    postprocess: 'sigmoid',
  },
};

export interface DeviceInferenceProfile {
  tier: DevicePerformanceTier;
  preferredBackend: ExecutionBackend;
  inferenceResolution: number;
  maxSourceResolution: number;
  enableHighPrecisionMatte: boolean;
  concurrencyLimit: number;
}

export interface BgRemovalOptions {
  backgroundMode?: BackgroundMode;
  backgroundColor?: string;
  blurRadius?: number;
  featherRadius?: number;
  targetFormat?: TargetFormat;
  quality?: number;
  targetMaxKB?: number;
  resize?: {
    enabled: boolean;
    maxWidth?: number;
    maxHeight?: number;
    keepAspectRatio: boolean;
  };
  cropAspectRatio?: { width: number; height: number } | null;
  targetDPI?: number | null;
  rotation?: number;
  grayscale?: boolean;
  watermarkText?: string;
  overrideResolution?: number;
  overrideBackend?: ExecutionBackend;
  modelQuality?: BgModelQuality;
}

export type BgRemovalStage = 
  | 'idle'
  | 'downloading-model'
  | 'initializing-backend'
  | 'preprocessing'
  | 'inferring'
  | 'compositing'
  | 'encoding'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface BgRemovalProgress {
  operationId: string;
  stage: BgRemovalStage;
  progress: number; // 0 to 100
  message?: string;
  bytesLoaded?: number;
  bytesTotal?: number;
}

export interface SegmentationMaskData {
  maskBuffer: ArrayBuffer;
  maskWidth: number;
  maskHeight: number;
  inferenceResolution: number;
  backendUsed: ExecutionBackend;
  modelQuality?: BgModelQuality;
  inferenceTimeMs: number;
}

export interface BgRemovalResult {
  operationId: string;
  blob: Blob;
  file: File;
  previewUrl: string;
  width: number;
  height: number;
  format: TargetFormat;
  sizeBytes: number;
  backendUsed: ExecutionBackend;
  modelQuality?: BgModelQuality;
  inferenceTimeMs: number;
  totalTimeMs: number;
  maskData: {
    width: number;
    height: number;
    rawBuffer?: ArrayBuffer;
  };
  toImageFileItem: (customId?: string) => ImageFileItem;
}

export interface WorkerInitMessage {
  type: 'INIT';
  operationId: string;
  backend?: ExecutionBackend;
  modelQuality?: BgModelQuality;
}

export interface WorkerInferMessage {
  type: 'INFER';
  operationId: string;
  imageBitmap?: ImageBitmap;
  imageData?: ImageData;
  targetWidth: number;
  targetHeight: number;
  backend?: ExecutionBackend;
  modelQuality?: BgModelQuality;
}

export interface WorkerCancelMessage {
  type: 'CANCEL';
  operationId: string;
}

export interface WorkerDisposeMessage {
  type: 'DISPOSE';
}

export type WorkerInboundMessage = 
  | WorkerInitMessage
  | WorkerInferMessage
  | WorkerCancelMessage
  | WorkerDisposeMessage;

export interface WorkerProgressResponse {
  type: 'PROGRESS';
  operationId: string;
  stage: BgRemovalStage;
  progress: number;
  message?: string;
  bytesLoaded?: number;
  bytesTotal?: number;
}

export interface WorkerSuccessResponse {
  type: 'SUCCESS';
  operationId: string;
  maskBuffer: ArrayBuffer;
  maskWidth: number;
  maskHeight: number;
  backendUsed: ExecutionBackend;
  inferenceTimeMs: number;
}

export interface WorkerErrorResponse {
  type: 'ERROR';
  operationId: string;
  error: string;
  fallbackAvailable?: boolean;
}

export type WorkerOutboundMessage =
  | WorkerProgressResponse
  | WorkerSuccessResponse
  | WorkerErrorResponse;
