/**
 * Which registry rows the server can run right now (ticket MA50 decision 9; the MA29 capability
 * hook, first user). A row with `capability: 'photo'` is hidden when `GET /photo/capabilities`
 * says `enabled: false` or `render: false`. While the capabilities are loading, or when the call
 * fails, the row is shown (the editor itself says "isn't available right now"). `photoHeal` rows
 * (MA52) are also hidden when `heal` is false.
 *
 * MA30: the `documentScan` row (`GET /document-scan/capabilities`) is HIDDEN while loading, when the call
 * failed, when `enabled` is false, and when neither printed OCR nor handwriting is available (ticket
 * decision 5). The ticket named a new `capabilities.ts`; this file is that gate (parity review §2.2).
 */
import type { DocumentScanCapabilities } from '@/api/schemas/documentScan';
import type { PhotoCapabilities } from '@/api/schemas/photo';
import type { VoicesCapabilities } from '@/api/schemas/voices';
import { useGetDocumentScanCapabilitiesQuery } from '@/api/endpoints/documentScan';
import { useGetPhotoCapabilitiesQuery } from '@/photo/projectsApi';
import { useVoicesCapabilities } from '@/voices/useVoicesCapabilities';
import { isVoiceCapabilityMet } from '@/voices/gating';
import type { AnyToolDefinition } from './types';

export interface Capabilities {
  photo?: Pick<PhotoCapabilities, 'enabled' | 'render'> & { heal?: boolean };
  /**
   * MA34: the voices capabilities. Unlike photo, a Voices row is HIDDEN while this is loading or when the
   * call failed (`undefined`): the rows only appear once the server has answered.
   */
  voices?: Pick<VoicesCapabilities, 'enabled' | 'limits'>;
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

/** A filter for tool lists (Tools tab, search, intake). */
export function useToolAvailability(): (tool: AnyToolDefinition) => boolean {
  const photo = useGetPhotoCapabilitiesQuery();
  const voices = useVoicesCapabilities();
  const documentScan = useGetDocumentScanCapabilitiesQuery(undefined, {
    refetchOnMountOrArgChange: 60,
    refetchOnFocus: true,
    refetchOnReconnect: true,
  });
  const caps: Capabilities = {
    photo: photo.data,
    voices: voices.caps,
    documentScan: documentScan.isError ? undefined : documentScan.data,
  };
  return (tool) => isToolAvailable(tool, caps);
}
