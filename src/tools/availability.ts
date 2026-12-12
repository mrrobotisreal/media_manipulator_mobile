/**
 * Which registry rows the server can run right now (ticket MA50 decision 9; the MA29 capability
 * hook, first user). A row with `capability: 'photo'` is hidden when `GET /photo/capabilities`
 * says `enabled: false` or `render: false`. While the capabilities are loading, or when the call
 * fails, the row is shown (the editor itself says "isn't available right now"). `photoHeal` rows
 * (MA52) are also hidden when `heal` is false.
 *
 * MA29 extends this gate (the ticket asked for a new `capabilities.ts`; this file already was that
 * gate, see the MA29 session log): `videoRestore` / `imageRestore` rows are HIDDEN while their
 * capabilities load, when the call failed (video answers 503 when restoration is not configured), when
 * `enabled` is false, and when every model is `available: false`.
 *
 * MA30: the `documentScan` row (`GET /document-scan/capabilities`) is HIDDEN while loading, when the call
 * failed, when `enabled` is false, and when neither printed OCR nor handwriting is available (ticket
 * decision 5; the ticket's `capabilities.ts` is this file, parity review §2.2).
 */
import type { DocumentScanCapabilities } from '@/api/schemas/documentScan';
import type { PhotoCapabilities } from '@/api/schemas/photo';
import type {
  ImageRestoreCapabilities,
  RestoreModelInfo,
  VideoRestoreCapabilities,
} from '@/api/schemas/restore';
import type { VoicesCapabilities } from '@/api/schemas/voices';
import { useGetDocumentScanCapabilitiesQuery } from '@/api/endpoints/documentScan';
import {
  useGetImageRestoreCapabilitiesQuery,
  useGetVideoRestoreCapabilitiesQuery,
} from '@/api/endpoints/restore';
import { useGetPhotoCapabilitiesQuery } from '@/photo/projectsApi';
import { useVoicesCapabilities } from '@/voices/useVoicesCapabilities';
import { useCurrentTier } from '@/quota/useTierFacts';
import { isVoiceCapabilityMet } from '@/voices/gating';
import type { AnyToolDefinition } from './types';

/** The slice of a restoration capabilities answer the gate reads. */
export interface RestoreGate {
  enabled: boolean;
  models: Pick<RestoreModelInfo, 'available'>[];
}

export interface Capabilities {
  photo?: Pick<PhotoCapabilities, 'enabled' | 'render'> & { heal?: boolean };
  /**
   * MA34: the voices capabilities. Unlike photo, a Voices row is HIDDEN while this is loading or when the
   * call failed (`undefined`): the rows only appear once the server has answered.
   */
  voices?: Pick<VoicesCapabilities, 'enabled' | 'limits'>;
  /** MA29: `undefined` while loading or after a failed call (503): the row stays hidden. */
  videoRestore?: RestoreGate;
  imageRestore?: RestoreGate;
  /** MA30: hidden until the server has answered (like voices). */
  documentScan?: Pick<
    DocumentScanCapabilities,
    'enabled' | 'printedAvailable' | 'handwritingAvailable'
  >;
}

/** MA30 decision 5: the document scanner row needs the feature on and at least one recognizer. */
export function isDocumentScanAvailable(caps: Capabilities['documentScan']): boolean {
  return !!caps && caps.enabled && (caps.printedAvailable || caps.handwritingAvailable);
}

/** A restoration row runs when the server answered, is enabled, and has at least one usable model. */
export function isRestoreRunnable(gate: RestoreGate | undefined): boolean {
  return Boolean(gate?.enabled && gate.models.some((m) => m.available));
}

export function isToolAvailable(
  tool: Pick<AnyToolDefinition, 'capability'>,
  caps: Capabilities,
): boolean {
  if (
    tool.capability === 'voiceClone' ||
    tool.capability === 'voiceDesign' ||
    tool.capability === 'voiceChange' ||
    tool.capability === 'voiceShift'
  ) {
    return isVoiceCapabilityMet(tool.capability, caps.voices);
  }
  if (tool.capability === 'videoRestore') return isRestoreRunnable(caps.videoRestore);
  if (tool.capability === 'imageRestore') return isRestoreRunnable(caps.imageRestore);
  if (tool.capability === 'documentScan') return isDocumentScanAvailable(caps.documentScan);
  if (tool.capability === 'photo' || tool.capability === 'photoHeal') {
    const p = caps.photo;
    if (!p) return true;
    if (!p.enabled || p.render === false) return false;
    // MA52: Remove blemishes is hidden when the tier (or the server) has no heal.
    return tool.capability !== 'photoHeal' || p.heal !== false;
  }
  return true;
}

/** The live answers: the restoration ones in full (the tool screen hands them to the forms). */
export interface LiveCapabilities extends Capabilities {
  videoRestore?: VideoRestoreCapabilities;
  imageRestore?: ImageRestoreCapabilities;
  /** The restoration calls answered or failed (false while loading): a deep link may decide now. */
  restoreSettled: { videoRestore: boolean; imageRestore: boolean };
}

/** The current capability answers (each `undefined` while loading or after an error). */
export function useCapabilities(): LiveCapabilities {
  const photo = useGetPhotoCapabilitiesQuery();
  const voices = useVoicesCapabilities();
  // MA97 (MM236): the video answer is per caller (clip limit, long mode), so its cache follows the tier:
  // a plan change or another account refetches it, like the web's `[uid, tier]` key. Sign-out resets
  // the whole API cache.
  const tier = useCurrentTier();
  const video = useGetVideoRestoreCapabilitiesQuery(tier ?? undefined);
  const image = useGetImageRestoreCapabilitiesQuery();
  const documentScan = useGetDocumentScanCapabilitiesQuery(undefined, {
    refetchOnMountOrArgChange: 60,
    refetchOnFocus: true,
    refetchOnReconnect: true,
  });
  return {
    photo: photo.data,
    voices: voices.caps,
    videoRestore: video.isError ? undefined : video.data,
    imageRestore: image.isError ? undefined : image.data,
    documentScan: documentScan.isError ? undefined : documentScan.data,
    restoreSettled: {
      videoRestore: video.isSuccess || video.isError,
      imageRestore: image.isSuccess || image.isError,
    },
  };
}

/** A filter for tool lists (Tools tab, search, intake). */
export function useToolAvailability(): (tool: AnyToolDefinition) => boolean {
  const caps = useCapabilities();
  return (tool) => isToolAvailable(tool, caps);
}
