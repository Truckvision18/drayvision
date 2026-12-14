import { launchCamera } from 'react-native-image-picker';

export interface CapturedPhoto {
  base64: string;
  width: number;
  height: number;
  /** When the shutter fired, by the device clock. */
  capturedAt: string;
}

export type CaptureResult = { kind: 'photo'; photo: CapturedPhoto } | { kind: 'cancelled' } | { kind: 'error'; message: string };

/**
 * The ONLY way the app takes a contribution photo: the system camera, a fresh capture (never a
 * library pick, so an old photo can't pass as current), not saved to the camera roll. Resized on
 * the device to save the driver's data; our API blurs faces and plates and strips all metadata.
 * Callers must check the photo policy (no-photo zones) BEFORE calling this.
 */
export async function takePhoto(now: () => Date = () => new Date()): Promise<CaptureResult> {
  try {
    const res = await launchCamera({ mediaType: 'photo', includeBase64: true, maxWidth: 2048, maxHeight: 2048, quality: 0.8, saveToPhotos: false, cameraType: 'back' });
    if (res.didCancel) return { kind: 'cancelled' };
    if (res.errorCode) {
      return { kind: 'error', message: res.errorCode === 'permission' ? 'Camera access is off for DrayVision. Turn it on in Settings to add a photo.' : res.errorCode === 'camera_unavailable' ? 'No camera is available on this device.' : 'The camera couldn’t take a photo. Try again.' };
    }
    const a = res.assets?.[0];
    if (!a?.base64 || !a.width || !a.height) return { kind: 'error', message: 'The camera didn’t return a photo. Try again.' };
    return { kind: 'photo', photo: { base64: a.base64, width: a.width, height: a.height, capturedAt: now().toISOString() } };
  } catch {
    return { kind: 'error', message: 'The camera couldn’t take a photo. Try again.' };
  }
}
