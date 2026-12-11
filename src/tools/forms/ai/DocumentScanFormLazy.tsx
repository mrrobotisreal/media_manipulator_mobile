import type { DocumentScanForm as Form } from '../../options/documentScan';
import type { ToolFormProps } from '../../types';

/**
 * Lazy (MA30): keeps lucide, gesture-handler, expo-image and the scanner out of the registry import graph
 * (jest never loads the native runtime), like `FacePicker` in `ImageAiForms.tsx`.
 */
export function DocumentScanForm(props: ToolFormProps<Form>) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const C = require('@/documentScan/ui/DocumentScanForm')
    .DocumentScanForm as typeof import('@/documentScan/ui/DocumentScanForm').DocumentScanForm;
  return <C {...props} />;
}
