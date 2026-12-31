/**
 * Hot Folder action registry.
 *
 * Every action is a thin wrapper around an EXISTING processor; the processors
 * are imported lazily so that the tool page stays light and the heavy engines
 * (Tesseract, PyMuPDF, Ghostscript...) load only when the action first runs.
 */

import type { ProcessOutput, ProgressCallback } from '@/types/pdf';
import type { SavedWorkflow, WorkflowEdge, WorkflowNode, WorkflowOutputFile } from '@/types/workflow';
import { buildOutputName, type HotActionRunner, type HotOutputFile } from './engine';

export type HotActionId =
  | 'ocr'
  | 'compress'
  | 'images-to-pdf'
  | 'pdfa'
  | 'watermark'
  | 'remove-blank'
  | 'merge'
  | 'workflow';

export interface HotActionSettings {
  /** Tesseract language code for OCR (e.g. "eng"). */
  ocrLanguage: string;
  compressQuality: 'low' | 'medium' | 'high' | 'maximum';
  pdfaLevel: '1b' | '2b' | '3b';
  watermarkText: string;
  watermarkOpacity: number;
  /** Combine all images of one polling cycle into one PDF instead of one PDF each. */
  imagesCombine: boolean;
  /** Id of the saved workflow to run (action "workflow"). */
  workflowId: string;
}

export const DEFAULT_HOT_ACTION_SETTINGS: HotActionSettings = {
  ocrLanguage: 'eng',
  compressQuality: 'medium',
  pdfaLevel: '2b',
  watermarkText: 'CONFIDENTIAL',
  watermarkOpacity: 0.25,
  imagesCombine: false,
  workflowId: '',
};

export const PDF_EXTENSIONS = ['pdf'] as const;
export const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff', 'gif', 'heic', 'heif', 'svg'] as const;

export interface HotActionDefinition {
  id: HotActionId;
  /** Input extensions (without dot). Empty = any file. */
  extensions: readonly string[];
  /** True when all files of one cycle are handed to the action together. */
  isBatch: (settings: HotActionSettings) => boolean;
  run: (files: File[], settings: HotActionSettings, onProgress?: ProgressCallback) => Promise<HotOutputFile[]>;
}

/** Turn a processor result into named output files, failing loudly on errors. */
export function outputsFromResult(
  result: ProcessOutput,
  inputName: string,
  suffix: string,
  fallbackExt = '.pdf'
): HotOutputFile[] {
  if (!result.success || !result.result) {
    throw new Error(result.error?.message || 'Processing failed');
  }
  const blobs = Array.isArray(result.result) ? result.result : [result.result];
  if (blobs.length === 0) throw new Error('Processing produced no output');
  return blobs.map((blob, i) => ({
    name: buildOutputName(inputName, blobs.length > 1 ? `${suffix}_${i + 1}` : suffix, extensionForBlob(blob, fallbackExt)),
    blob,
  }));
}

function extensionForBlob(blob: Blob, fallback: string): string {
  switch (blob.type) {
    case 'application/pdf':
      return '.pdf';
    case 'application/zip':
      return '.zip';
    case 'text/plain':
      return '.txt';
    case 'application/json':
      return '.json';
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    default:
      return fallback;
  }
}

function single(files: File[]): File {
  if (files.length !== 1) throw new Error('This action handles one file at a time');
  return files[0];
}

function timestampName(prefix: string, date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${prefix}_${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.pdf`;
}

export const HOT_ACTIONS: Record<HotActionId, HotActionDefinition> = {
  ocr: {
    id: 'ocr',
    extensions: PDF_EXTENSIONS,
    isBatch: () => false,
    run: async (files, settings, onProgress) => {
      const file = single(files);
      const { ocrPDF } = await import('@/lib/pdf/processors/ocr');
      const result = await ocrPDF(
        file,
        { language: settings.ocrLanguage, languages: [settings.ocrLanguage] as never, outputFormat: 'searchable-pdf' },
        onProgress
      );
      return outputsFromResult(result, file.name, '_ocr');
    },
  },
  compress: {
    id: 'compress',
    extensions: PDF_EXTENSIONS,
    isBatch: () => false,
    run: async (files, settings, onProgress) => {
      const file = single(files);
      const { compressPDF } = await import('@/lib/pdf/processors/compress');
      const result = await compressPDF(file, { quality: settings.compressQuality }, onProgress);
      return outputsFromResult(result, file.name, '_compressed');
    },
  },
  'images-to-pdf': {
    id: 'images-to-pdf',
    extensions: IMAGE_EXTENSIONS,
    isBatch: (settings) => settings.imagesCombine,
    run: async (files, _settings, onProgress) => {
      if (files.length === 0) throw new Error('No images to convert');
      const { imagesToPDF } = await import('@/lib/pdf/processors/image-to-pdf');
      const result = await imagesToPDF(files, { batchMode: false }, onProgress);
      if (files.length === 1) return outputsFromResult(result, files[0].name, '', '.pdf').map(forcePdfName(files[0].name));
      return outputsFromResult(result, timestampName('images'), '');
    },
  },
  pdfa: {
    id: 'pdfa',
    extensions: PDF_EXTENSIONS,
    isBatch: () => false,
    run: async (files, settings, onProgress) => {
      const file = single(files);
      const { pdfToPdfA } = await import('@/lib/pdf/processors/pdf-to-pdfa');
      const result = await pdfToPdfA(file, { level: settings.pdfaLevel }, onProgress);
      return outputsFromResult(result, file.name, '_pdfa');
    },
  },
  watermark: {
    id: 'watermark',
    extensions: PDF_EXTENSIONS,
    isBatch: () => false,
    run: async (files, settings, onProgress) => {
      const file = single(files);
      const text = settings.watermarkText.trim();
      if (!text) throw new Error('Watermark text is empty');
      const { addWatermark } = await import('@/lib/pdf/processors/watermark');
      const result = await addWatermark(
        file,
        { type: 'text', text, position: 'diagonal', opacity: settings.watermarkOpacity, pages: 'all' },
        onProgress
      );
      return outputsFromResult(result, file.name, '_watermarked');
    },
  },
  'remove-blank': {
    id: 'remove-blank',
    extensions: PDF_EXTENSIONS,
    isBatch: () => false,
    run: async (files, _settings, onProgress) => {
      const file = single(files);
      const { removeBlankPages } = await import('@/lib/pdf/processors/remove-blank-pages');
      const result = await removeBlankPages(file, {}, onProgress);
      return outputsFromResult(result, file.name, '_noblank');
    },
  },
  merge: {
    id: 'merge',
    extensions: PDF_EXTENSIONS,
    isBatch: () => true,
    run: async (files, _settings, onProgress) => {
      if (files.length === 0) throw new Error('No files to merge');
      // A single arrival cannot be merged; pass it through unchanged.
      if (files.length === 1) return [{ name: files[0].name, blob: files[0] }];
      const { mergePDFs } = await import('@/lib/pdf/processors/merge');
      const result = await mergePDFs(files, {}, onProgress);
      return outputsFromResult(result, timestampName('merged'), '');
    },
  },
  workflow: {
    id: 'workflow',
    extensions: [],
    isBatch: () => false,
    run: async (files, settings, onProgress) => {
      const { getSavedWorkflows } = await import('@/lib/workflow/storage');
      const workflow = getSavedWorkflows().find((w) => w.id === settings.workflowId);
      if (!workflow) throw new Error('The selected workflow no longer exists');
      return runSavedWorkflow(workflow, files, onProgress);
    },
  },
};

function forcePdfName(inputName: string) {
  return (out: HotOutputFile): HotOutputFile => ({ ...out, name: buildOutputName(inputName, '', '.pdf') });
}

export const HOT_ACTION_IDS = Object.keys(HOT_ACTIONS) as HotActionId[];

/** Bind an action + settings into the runner shape the engine expects. */
export function createActionRunner(id: HotActionId, settings: HotActionSettings): HotActionRunner {
  const action = HOT_ACTIONS[id];
  return (files, ctx) => action.run(files, settings, ctx.onProgress);
}

/**
 * Headless run of a workflow saved in the workflow editor: nodes execute in
 * topological order, input nodes receive the hot-folder files, and the files
 * leaving the terminal nodes are the result.
 */
export async function runSavedWorkflow(
  workflow: Pick<SavedWorkflow, 'nodes' | 'edges' | 'name'>,
  files: File[],
  onProgress?: ProgressCallback
): Promise<HotOutputFile[]> {
  const [{ topologicalSort, findInputNodes, findOutputNodes, distributeFilesToInputNodes }, executor, utils] =
    await Promise.all([
      import('@/lib/workflow/engine'),
      import('@/lib/workflow/executor'),
      import('@/lib/workflow/execution-utils'),
    ]);

  const nodes = workflow.nodes as WorkflowNode[];
  const edges = workflow.edges as WorkflowEdge[];
  if (nodes.length === 0) throw new Error('The workflow is empty');
  const order = topologicalSort(nodes, edges);
  if (!order) throw new Error('The workflow contains a cycle');

  const inputNodes = findInputNodes(nodes, edges);
  const assignments = distributeFilesToInputNodes(files, inputNodes);
  const nodeOutputs = new Map<string, (Blob | WorkflowOutputFile)[]>();
  const activeBranches = new Map<string, 'true' | 'false'>();

  for (let i = 0; i < order.length; i++) {
    const node = nodes.find((n) => n.id === order[i]);
    if (!node) continue;
    const isInput = inputNodes.some((n) => n.id === node.id);
    // Never reuse files stored with the saved workflow: the hot folder supplies them.
    const cleanNode = { ...node, data: { ...node.data, inputFiles: undefined, outputFiles: undefined } } as WorkflowNode;
    const inputs = isInput
      ? assignments.get(node.id) ?? []
      : executor.collectInputFiles(node.id, nodes, edges, nodeOutputs, undefined, activeBranches);

    if (inputs.length === 0) {
      // Branch not taken, or an input node that accepts none of these files.
      nodeOutputs.set(node.id, []);
      continue;
    }

    const result = await executor.executeNode(cleanNode, inputs, (p) =>
      onProgress?.(((i + Math.min(p, 100) / 100) / order.length) * 100, node.data.label)
    );
    if (!result.success) {
      throw new Error(`${node.data.label}: ${result.error?.message || 'Processing failed'}`);
    }
    const branch = result.metadata?.activeBranch;
    if (branch === 'true' || branch === 'false') activeBranches.set(node.id, branch);
    nodeOutputs.set(node.id, utils.buildNodeOutputsFromResult(result, node.data.label, inputs));
  }

  const outputs: HotOutputFile[] = [];
  for (const node of findOutputNodes(nodes, edges)) {
    const produced = nodeOutputs.get(node.id) ?? [];
    produced.forEach((item, index) => {
      if (item instanceof File) {
        outputs.push({ name: item.name, blob: item });
      } else if (item instanceof Blob) {
        outputs.push({ name: `${workflow.name || 'workflow'}_${index + 1}.pdf`, blob: item });
      } else {
        outputs.push({ name: item.filename || `${workflow.name || 'workflow'}_${index + 1}.pdf`, blob: item.blob });
      }
    });
  }
  if (outputs.length === 0) throw new Error('The workflow produced no output for this file');
  return outputs;
}
